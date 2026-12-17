import { readFile } from "node:fs/promises";
import type { Schema } from "effect";
import { MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";
import type { Deferred } from "quickjs-wasi";
import { parseJson } from "../json.js";
import { bootstrap } from "./prelude.js";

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
  args: Array<Schema.Json>;
}

export type Reply =
  | { id: number; value: Schema.Json; bytes?: Uint8Array }
  | { id: number; error: string; name?: string; details?: Record<string, number> };

interface Bridge {
  names: Array<string>;
  call(request: Call): void;
  replies: AsyncIterator<Reply>;
  output(text: string, kind: string): void;
  interrupted: () => boolean;
}

// The guest encodes JSON as a string, leaving numbers for bare execution handles.
export class ExecutionReference {
  constructor(readonly id: number) {}
}

export async function runVm(
  wasm: WebAssembly.Module,
  program: Program,
  host: Bridge,
): Promise<Schema.Json | Uint8Array | ExecutionReference> {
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
      if (pending.size >= 64) {
        throw new RangeError("Too many pending host calls");
      }
      const encoded = args.toString();
      const bytes = Buffer.byteLength(encoded);
      if (pendingBytes + bytes > 16 * 1024 * 1024) {
        throw new RangeError("Pending host arguments exceed 16 MiB");
      }
      const params = parseJson(encoded);
      if (!Array.isArray(params)) {
        throw new TypeError("Expected a host argument array");
      }
      const id = nextId++;
      const promise = vm.newPromise();
      host.call({ id, name: name.toString(), args: params });
      pending.set(id, { promise, bytes });
      pendingBytes += bytes;
      return promise.handle;
    });
    const output = vm.newFunction("output", (value, kind) => {
      host.output(value.toString(), kind?.toString() ?? "text");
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
    if (main.promiseState !== 0) {
      break;
    }
    if (!pending.size) {
      throw new Error("Unresolved promise with no pending host calls");
    }
    const response = await host.replies.next();
    if (response.done) {
      throw new Error("Host disconnected");
    }
    const reply = response.value;
    const request = pending.get(reply.id);
    if (!request) {
      throw new Error("Unexpected host reply");
    }
    pending.delete(reply.id);
    const { promise, bytes } = request;
    pendingBytes -= bytes;
    vm.withScope(() => {
      if ("error" in reply) {
        const error = vm.newError(reply.error);
        if (reply.name) {
          error.setProp("name", vm.newString(reply.name));
        }
        for (const [key, number] of Object.entries(reply.details ?? {})) {
          error.setProp(key, vm.newNumber(number));
        }
        promise.reject(error);
        return;
      }
      const metadata = vm.newString(JSON.stringify(reply.value));
      if (!reply.bytes) {
        return promise.resolve(metadata);
      }
      const result = vm.newObject();
      result.setProp("metadata", metadata);
      result.setProp("bytes", vm.newArrayBuffer(reply.bytes));
      promise.resolve(result);
    });
  }

  const result = await vm.resolvePromise(main);
  if ("error" in result) {
    using error = result.error;
    if (!error.isError) {
      throw new Error(error.toString());
    }
    const failure = new Error(error.getProp("message").consume((h) => h.toString()));
    failure.name = error.getProp("name").consume((h) => h.toString());
    throw failure;
  }
  using value = result.value;
  if (value.isNumber) {
    return new ExecutionReference(value.toNumber());
  }
  return value.isArrayBuffer ? new Uint8Array(value.toArrayBuffer()) : parseJson(value.toString());
}
