import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { Schema } from "effect";
import { MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";
import type { JSValueHandle, Snapshot } from "quickjs-wasi";
import { vmMemoryLimit } from "./protocol.js";
import { standalone } from "../application.js";
import { parseJson } from "../json.js";
import { assetPath, engine, extensions } from "./assets.js";
import { bootstrap } from "./prelude.js";
import { urlBinding } from "./url.js";

const maxPendingCalls = 64;
const maxPendingArgBytes = 16 * 1024 * 1024;

declare const Bun: { embeddedFiles: ReadonlyArray<File> };

async function compile(file: string) {
  if (standalone) {
    const asset = Bun.embeddedFiles.find((entry) => basename(entry.name) === file);
    if (!asset) {
      throw new Error("Missing embedded QuickJS module: " + file);
    }
    return WebAssembly.compile(await asset.arrayBuffer());
  }
  const data = await readFile(assetPath(file));
  return WebAssembly.compile(data);
}

async function compileModules() {
  const [wasm, modules] = await Promise.all([
    compile(engine),
    Promise.all(extensions.map(async ({ name, file }) => ({ name, wasm: await compile(file) }))),
  ]);
  return { wasm, extensions: modules };
}

export type WasmModules = Awaited<ReturnType<typeof compileModules>>;
let modulePromise: Promise<WasmModules> | undefined;
export function loadWasm() {
  return (modulePromise ??= compileModules());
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

export type Reply<Bytes extends Uint8Array = Uint8Array> =
  | { id: number; value: Schema.Json; bytes?: Bytes }
  | { id: number; error: string; name?: string; details?: Record<string, number> };

export interface VmHost {
  call(request: Call): void;
  output(text: string, kind: string): void;
  interrupted: () => boolean;
}

// The guest encodes JSON as a string, leaving numbers for bare execution handles.
export class ExecutionReference {
  constructor(readonly id: number) {}
}

// Values with non-JSON members cross the worker boundary as a JSON
// description and one separate binary buffer. User JSON never carries tags.
export class StructuredValue {
  constructor(
    readonly metadata: string,
    readonly data: Uint8Array<ArrayBuffer>,
  ) {}
}

export type VmValue = Schema.Json | Uint8Array<ArrayBuffer> | ExecutionReference | StructuredValue;

export type VmTurnOutcome =
  | { readonly status: "suspended" }
  | { readonly status: "completed"; readonly value: VmValue }
  | { readonly status: "failed"; readonly error: Error };

export type ParkedSnapshot = Omit<Snapshot, "memory"> & {
  readonly memory: Uint8Array<ArrayBuffer>;
};

export interface ParkedVm {
  readonly snapshot: ParkedSnapshot;
  readonly compressed: boolean;
  readonly tokens: { main: number; settle: number };
  readonly memoryLimit: number;
  readonly pendingBytes: ReadonlyArray<readonly [number, number]>;
}

export interface VmSession {
  advance(replies?: ReadonlyArray<Reply>): Promise<VmTurnOutcome>;
  park(): ParkedVm;
  dispose(): void;
}

function normalizeVmError(error: unknown): Error {
  // Copy name and message out before disposing the VM so no JSException handle outlives it.
  if (error instanceof Error) {
    const plain = new Error(error.message);
    plain.name = error.name;
    return plain;
  }
  return new Error(String(error));
}

function extractGuestError(error: JSValueHandle): Error {
  if (!error.isError) {
    return new Error(error.toString());
  }
  const failure = new Error(error.getProp("message").consume((h) => h.toString()));
  failure.name = error.getProp("name").consume((h) => h.toString());
  return failure;
}

function decodeGuestValue(value: JSValueHandle): VmValue {
  if (value.isNumber) {
    return new ExecutionReference(value.toNumber());
  }
  if (value.isArrayBuffer) {
    return new Uint8Array(value.toArrayBuffer());
  }
  if (value.isObject) {
    return new StructuredValue(
      value.getProp("metadata").consume((h) => h.toString()),
      value.getProp("bytes").consume((h) => new Uint8Array(h.toArrayBuffer())),
    );
  }
  return parseJson(value.toString());
}

// Only the guest owns promise resolvers. The host needs the outstanding
// argument sizes to enforce both budgets after migration to another worker.
function makeBindings(
  vm: QuickJS,
  host: VmHost,
  undefinedHandle: JSValueHandle,
  entries: ParkedVm["pendingBytes"] = [],
) {
  const pending = new Map(entries);
  let used = 0;
  for (const bytes of pending.values()) {
    used += bytes;
  }

  function call(idHandle: JSValueHandle, nameHandle: JSValueHandle, argsHandle: JSValueHandle) {
    if (pending.size >= maxPendingCalls) {
      throw new RangeError("Too many pending host calls");
    }
    const encoded = argsHandle.toString();
    const bytes = Buffer.byteLength(encoded);
    const total = used + bytes;
    if (total > maxPendingArgBytes) {
      throw new RangeError("Pending host arguments exceed 16 MiB");
    }
    const params = parseJson(encoded);
    if (!Array.isArray(params)) {
      throw new TypeError("Expected a host argument array");
    }
    const id = idHandle.toNumber();
    if (!Number.isSafeInteger(id) || id < 1 || pending.has(id)) {
      throw new TypeError("Invalid host call ID");
    }
    const name = nameHandle.toString();
    host.call({ id, name, args: params });
    pending.set(id, bytes);
    used = total;
    return undefinedHandle;
  }

  function output(value: JSValueHandle, kind?: JSValueHandle) {
    host.output(value.toString(), kind?.toString() ?? "text");
    return undefinedHandle;
  }

  function consume(id: number) {
    const bytes = pending.get(id);
    if (bytes === undefined) {
      throw new Error("Unexpected host reply");
    }
    pending.delete(id);
    used -= bytes;
  }

  return { call, output, consume, pending, url: urlBinding(vm, undefinedHandle) };
}

function encodeReply(vm: QuickJS, reply: Reply) {
  if ("error" in reply) {
    const error = vm.newError(reply.error);
    if (reply.name) {
      error.setProp("name", vm.newString(reply.name));
    }
    for (const [key, number] of Object.entries(reply.details ?? {})) {
      error.setProp(key, vm.newNumber(number));
    }
    return error;
  }
  const metadata = vm.newString(JSON.stringify(reply.value));
  if (!reply.bytes) {
    return metadata;
  }
  const result = vm.newObject();
  result.setProp("metadata", metadata);
  result.setProp("bytes", vm.newArrayBuffer(reply.bytes));
  return result;
}

interface SessionInit {
  vm: QuickJS;
  host: VmHost;
  main: JSValueHandle;
  settle: JSValueHandle;
  undefinedHandle: JSValueHandle;
  memoryLimit: number;
  bindings: ReturnType<typeof makeBindings>;
  tokens?: ParkedVm["tokens"];
}

function makeSession({
  vm,
  host,
  main,
  settle,
  undefinedHandle,
  memoryLimit,
  bindings,
  tokens,
}: SessionInit): VmSession {
  function apply(reply: Reply) {
    if (host.interrupted()) {
      throw new Error("Interrupted");
    }
    bindings.consume(reply.id);
    // Cached singleton handles leave their WASM boxes behind on restore.
    vm.withScope(() => {
      const ok = "error" in reply ? vm.getFalse() : vm.getTrue();
      vm.callFunction(settle, undefinedHandle, vm.newNumber(reply.id), ok, encodeReply(vm, reply));
    });
  }

  async function result(): Promise<VmTurnOutcome> {
    const outcome = await vm.resolvePromise(main);
    if ("error" in outcome) {
      using error = outcome.error;
      return { status: "failed", error: extractGuestError(error) };
    }
    using value = outcome.value;
    return { status: "completed", value: decodeGuestValue(value) };
  }

  // Empty input runs the bootstrap jobs. Thereafter each reply gets a full
  // microtask checkpoint, even when several replies shared a single message.
  async function advance(replies: ReadonlyArray<Reply> = []): Promise<VmTurnOutcome> {
    try {
      for (const reply of replies.length ? replies : [undefined]) {
        if (reply) {
          apply(reply);
        }
        // A scope around guest code would retain handles for every caught
        // host exception until the guest finally yielded.
        vm.executePendingJobs();
        if (main.promiseState !== 0) {
          const outcome = await result();
          vm.dispose();
          return outcome;
        }
      }
      if (!bindings.pending.size) {
        throw new Error("Unresolved promise with no pending host calls");
      }
      return { status: "suspended" };
    } catch (error) {
      const normalized = normalizeVmError(error);
      vm.dispose();
      return { status: "failed", error: normalized };
    }
  }

  function park(): ParkedVm {
    try {
      // The original exported boxes must stay live in the image. Imports
      // duplicate them, so release only those duplicates before snapshotting.
      undefinedHandle.dispose();
      if (tokens) {
        main.dispose();
        settle.dispose();
      }
      const roots = tokens ?? { main: vm.exportHandle(main), settle: vm.exportHandle(settle) };
      vm.runGC();
      const raw = vm.snapshot();
      const packed = zstdCompressSync(raw.memory, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 },
      });
      const compressed = packed.byteLength < raw.memory.byteLength;
      return {
        snapshot: { ...raw, memory: new Uint8Array(compressed ? packed : raw.memory) },
        compressed,
        tokens: roots,
        memoryLimit,
        pendingBytes: Array.from(bindings.pending),
      };
    } finally {
      vm.dispose();
    }
  }

  return { advance, park, dispose: () => vm.dispose() };
}

function bootstrapGuest(
  vm: QuickJS,
  program: Program,
  names: ReadonlyArray<string>,
  undefinedHandle: JSValueHandle,
  bindings: ReturnType<typeof makeBindings>,
) {
  // Bootstrap can run guest code synchronously. As for pending jobs, keep
  // individual handles scoped without installing a VM-wide handle scope.
  using bootstrapFn = vm.evalCode(bootstrap);
  using code = vm.newString(program.code);
  using input = vm.newString(JSON.stringify(program.input ?? null));
  using globals = vm.newString(JSON.stringify(names));
  using call = vm.newFunction("call", bindings.call);
  using output = vm.newFunction("output", bindings.output);
  using url = vm.newFunction("url", bindings.url);
  using handles = vm.callFunction(
    bootstrapFn,
    undefinedHandle,
    code,
    input,
    globals,
    call,
    output,
    url,
  );
  return { main: handles.getProp("main"), settle: handles.getProp("settle") };
}

type Source = { program: Program; names: ReadonlyArray<string> } | { parked: ParkedVm };

export async function openVm(
  modules: WasmModules,
  source: Source,
  host: VmHost,
): Promise<VmSession> {
  const parked = "parked" in source ? source.parked : undefined;
  const memoryLimit =
    ("program" in source ? source.program : source.parked).memoryLimit ?? vmMemoryLimit;
  const options = {
    ...modules,
    memoryLimit,
    maxStackSize: MAX_STACK_SIZE,
    interruptHandler: host.interrupted,
  };
  const vm = parked
    ? await QuickJS.restore(
        {
          ...parked.snapshot,
          memory: parked.compressed
            ? new Uint8Array(zstdDecompressSync(parked.snapshot.memory))
            : parked.snapshot.memory,
        },
        options,
      )
    : await QuickJS.create(options);
  try {
    // All callbacks borrow one handle for this residency, outside any scope.
    const undefinedHandle = vm.getUndefined();
    const bindings = makeBindings(vm, host, undefinedHandle, parked?.pendingBytes);
    const init = { vm, host, undefinedHandle, memoryLimit, bindings };
    if ("program" in source) {
      const handles = bootstrapGuest(vm, source.program, source.names, undefinedHandle, bindings);
      return makeSession({ ...init, ...handles });
    }
    vm.registerHostCallback("call", bindings.call);
    vm.registerHostCallback("output", bindings.output);
    vm.registerHostCallback("url", bindings.url);
    const { tokens } = source.parked;
    const main = vm.importHandle(tokens.main);
    const settle = vm.importHandle(tokens.settle);
    return makeSession({ ...init, main, settle, tokens });
  } catch (error) {
    const normalized = normalizeVmError(error);
    vm.dispose();
    throw normalized;
  }
}
