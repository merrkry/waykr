import { readFile } from "node:fs/promises";
import type { Schema } from "effect";
import { MAX_STACK_SIZE, QuickJS, type Deferred } from "quickjs-wasi";

let modulePromise: Promise<WebAssembly.Module> | undefined;
export function loadWasm() {
  return (modulePromise ??= readFile(
    new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")),
  ).then((data) => WebAssembly.compile(data)));
}

export interface Program {
  code: string;
  input?: Schema.Json;
  memoryLimit?: number;
}

export interface Call {
  id: number;
  name: string;
  args: Schema.Json[];
}

export type Reply = { id: number; value: Schema.Json } | { id: number; error: string };

interface Bridge {
  names: string[];
  call(request: Call): void;
  replies: AsyncIterator<Reply>;
  output(text: string): void;
  interrupted(): boolean;
}

// Keep serialization in the guest. Host callbacks only receive strings, never
// arbitrary guest objects whose getters could re-enter the VM.
const bootstrap = `(async (code, input, names, call, output) => {
  const {parse, stringify} = JSON
  const encode = value => stringify(value, (_, v) => {
    if (typeof v === "number" && !Number.isFinite(v) ||
        typeof v === "undefined" || typeof v === "function" || typeof v === "symbol")
      throw new TypeError("Expected a JSON value")
    return v
  })
  for (const name of parse(names)) {
    globalThis[name] = async (...args) => parse(await call(name, encode(args)))
  }
  globalThis.text = value => output(typeof value === "string" ? value : encode(value))
  const AsyncFunction = (async () => {}).constructor
  const value = await new AsyncFunction("input", code)(parse(input))
  return value === undefined ? "null" : encode(value)
})`;

export async function runVm(
  wasm: WebAssembly.Module,
  program: Program,
  host: Bridge,
): Promise<Schema.Json> {
  const pending = new Map<number, { promise: Deferred; bytes: number }>();
  let pendingBytes = 0;
  let nextId = 1;
  using vm = await QuickJS.create({
    wasm,
    memoryLimit: program.memoryLimit ?? 256 * 1024 * 1024,
    maxStackSize: MAX_STACK_SIZE,
    interruptHandler: host.interrupted,
  });

  using main = vm.withScope((scope) => {
    const call = vm.newFunction("call", (name, args) => {
      if (pending.size >= 64) throw new RangeError("Too many pending host calls");
      const encoded = args!.toString();
      const bytes = Buffer.byteLength(encoded);
      if (pendingBytes + bytes > 16 * 1024 * 1024)
        throw new RangeError("Pending host arguments exceed 16 MiB");
      const id = nextId++;
      const promise = vm.newPromise();
      host.call({ id, name: name!.toString(), args: JSON.parse(encoded) });
      pending.set(id, { promise, bytes });
      pendingBytes += bytes;
      return promise.handle;
    });
    const output = vm.newFunction("output", (value) => {
      host.output(value!.toString());
      return vm.undefined;
    });
    return scope.escape(
      vm.callFunction(
        vm.evalCode(bootstrap),
        vm.undefined,
        vm.newString(program.code),
        vm.newString(JSON.stringify(program.input ?? null)),
        vm.newString(JSON.stringify(host.names)),
        call,
        output,
      ),
    );
  });

  // Only resume QuickJS after control has returned from the previous drain.
  // Keeping the VM alive here also keeps the guest's suspended closures alive.
  for (;;) {
    vm.withScope(() => vm.executePendingJobs());
    if (main.promiseState !== 0) break;
    if (!pending.size) throw new Error("Unresolved promise with no pending host calls");
    const { value: reply, done } = await host.replies.next();
    if (done) throw new Error("Host disconnected");
    const request = pending.get(reply.id);
    if (!request) throw new Error("Unexpected host reply");
    pending.delete(reply.id);
    const { promise, bytes } = request;
    pendingBytes -= bytes;
    vm.withScope(() => {
      if ("error" in reply) promise.reject(vm.newError(reply.error));
      else promise.resolve(vm.newString(JSON.stringify(reply.value)));
    });
  }

  const result = await vm.resolvePromise(main);
  if ("error" in result) {
    using error = result.error;
    if (!error.isError) throw new Error(error.toString());
    const failure = new Error(error.getProp("message").consume((h) => h.toString()));
    failure.name = error.getProp("name").consume((h) => h.toString());
    throw failure;
  }
  using value = result.value;
  return JSON.parse(value.toString());
}
