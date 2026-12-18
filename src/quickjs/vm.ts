import { readFile } from "node:fs/promises";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { Schema } from "effect";
import { MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";
import type { JSValueHandle, Snapshot } from "quickjs-wasi";
import { parseJson } from "../json.js";
import { bootstrap } from "./prelude.js";

const defaultMemoryLimit = 256 * 1024 * 1024;
const maxPendingCalls = 64;
const maxPendingArgBytes = 16 * 1024 * 1024;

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

export interface VmHost {
  call(request: Call): void;
  output(text: string, kind: string): void;
  interrupted: () => boolean;
}

interface Bridge extends VmHost {
  names: Array<string>;
  replies: AsyncIterator<Reply>;
}

// The guest encodes JSON as a string, leaving numbers for bare execution handles.
export class ExecutionReference {
  constructor(readonly id: number) {}
}

export type VmValue = Schema.Json | Uint8Array | ExecutionReference;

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
  readonly mainToken: number;
  readonly settleToken: number;
  readonly memoryLimit: number;
  readonly pendingBytes: ReadonlyArray<readonly [number, number]>;
}

export interface VmSession {
  drain(): Promise<VmTurnOutcome>;
  deliver(replies: ReadonlyArray<Reply>): Promise<VmTurnOutcome>;
  park(): ParkedVm;
  dispose(): void;
}

function ownBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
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
  return value.isArrayBuffer ? new Uint8Array(value.toArrayBuffer()) : parseJson(value.toString());
}

interface PendingState {
  bytes: number;
}

function makeCallHandler(
  undefinedHandle: JSValueHandle,
  pending: Map<number, number>,
  state: PendingState,
  host: VmHost,
) {
  return (idHandle: JSValueHandle, nameHandle: JSValueHandle, argsHandle: JSValueHandle) => {
    if (pending.size >= maxPendingCalls) {
      throw new RangeError("Too many pending host calls");
    }
    const encoded = argsHandle.toString();
    const bytes = Buffer.byteLength(encoded);
    const total = state.bytes + bytes;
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
    state.bytes = total;
    return undefinedHandle;
  };
}

function makeOutputHandler(undefinedHandle: JSValueHandle, host: VmHost) {
  return (value: JSValueHandle, kind?: JSValueHandle) => {
    host.output(value.toString(), kind?.toString() ?? "text");
    return undefinedHandle;
  };
}

interface SessionInit {
  readonly vm: QuickJS;
  readonly main: JSValueHandle;
  readonly settle: JSValueHandle;
  readonly undefinedHandle: JSValueHandle;
  readonly mainToken: number;
  readonly settleToken: number;
  readonly memoryLimit: number;
  readonly pending: Map<number, number>;
  readonly state: PendingState;
  readonly host: VmHost;
  readonly restored: boolean;
}

function makeSession({
  vm,
  main,
  settle,
  undefinedHandle,
  mainToken,
  settleToken,
  memoryLimit,
  pending,
  state,
  host,
  restored,
}: SessionInit): VmSession {
  let disposed = false;
  let handlesDisposed = false;
  let undefinedDisposed = false;

  function disposeUndefined() {
    if (undefinedDisposed) {
      return;
    }
    undefinedDisposed = true;
    undefinedHandle.dispose();
  }

  function disposeHandles() {
    if (handlesDisposed) {
      return;
    }
    handlesDisposed = true;
    main.dispose();
    settle.dispose();
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    disposeUndefined();
    disposeHandles();
    vm.dispose();
  }

  async function drainStep(): Promise<VmTurnOutcome | undefined> {
    try {
      vm.withScope(() => vm.executePendingJobs());
      if (main.promiseState === 0) {
        return undefined;
      }
      const result = await vm.resolvePromise(main);
      if ("error" in result) {
        using error = result.error;
        const failure = extractGuestError(error);
        dispose();
        return { status: "failed", error: failure };
      }
      using value = result.value;
      const decoded = decodeGuestValue(value);
      dispose();
      return { status: "completed", value: decoded };
    } catch (error) {
      const normalized = normalizeVmError(error);
      dispose();
      return { status: "failed", error: normalized };
    }
  }

  function finishDrain(): VmTurnOutcome {
    if (!pending.size) {
      dispose();
      return {
        status: "failed",
        error: new Error("Unresolved promise with no pending host calls"),
      };
    }
    return { status: "suspended" };
  }

  async function drain(): Promise<VmTurnOutcome> {
    return (await drainStep()) ?? finishDrain();
  }

  // Drain microtasks after each reply so Promise.race ordering, early exit on
  // settlement, and memory reuse match single-reply delivery.
  async function deliver(replies: ReadonlyArray<Reply>): Promise<VmTurnOutcome> {
    for (const reply of replies) {
      if (host.interrupted()) {
        dispose();
        return { status: "failed", error: new Error("Interrupted") };
      }
      const bytes = pending.get(reply.id);
      if (bytes === undefined) {
        dispose();
        return { status: "failed", error: new Error("Unexpected host reply") };
      }
      pending.delete(reply.id);
      state.bytes -= bytes;
      try {
        // Use scoped primitive handles rather than vm.undefined/true/false
        // singletons, whose WASM boxes would leak across repeated restores.
        vm.withScope(() => {
          if ("error" in reply) {
            const error = vm.newError(reply.error);
            if (reply.name) {
              error.setProp("name", vm.newString(reply.name));
            }
            for (const [key, number] of Object.entries(reply.details ?? {})) {
              error.setProp(key, vm.newNumber(number));
            }
            vm.callFunction(settle, undefinedHandle, vm.newNumber(reply.id), vm.getFalse(), error);
            return;
          }
          const metadata = vm.newString(JSON.stringify(reply.value));
          if (!reply.bytes) {
            vm.callFunction(
              settle,
              undefinedHandle,
              vm.newNumber(reply.id),
              vm.getTrue(),
              metadata,
            );
            return;
          }
          const result = vm.newObject();
          result.setProp("metadata", metadata);
          result.setProp("bytes", vm.newArrayBuffer(reply.bytes));
          vm.callFunction(settle, undefinedHandle, vm.newNumber(reply.id), vm.getTrue(), result);
        });
      } catch (error) {
        const normalized = normalizeVmError(error);
        dispose();
        return { status: "failed", error: normalized };
      }
      const settled = await drainStep();
      if (settled) {
        return settled;
      }
    }
    return finishDrain();
  }

  function park(): ParkedVm {
    try {
      // Release session-owned handles before snapshotting: undefinedHandle is
      // never exported, and restored VMs already keep their exported boxes in memory.
      disposeUndefined();
      if (restored) {
        disposeHandles();
      }
      vm.runGC();
      const raw = vm.snapshot();
      const packed = zstdCompressSync(raw.memory, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 },
      });
      const compressed = packed.byteLength < raw.memory.byteLength;
      const snapshot: ParkedSnapshot = {
        ...raw,
        memory: compressed ? ownBuffer(packed) : ownBuffer(raw.memory),
      };
      return {
        snapshot,
        compressed,
        mainToken,
        settleToken,
        memoryLimit,
        pendingBytes: Array.from(pending.entries()),
      };
    } finally {
      dispose();
    }
  }

  return { drain, deliver, park, dispose };
}

export async function startVm(
  wasm: WebAssembly.Module,
  program: Program,
  names: ReadonlyArray<string>,
  host: VmHost,
): Promise<VmSession> {
  const memoryLimit = program.memoryLimit ?? defaultMemoryLimit;
  const vm = await QuickJS.create({
    wasm,
    memoryLimit,
    maxStackSize: MAX_STACK_SIZE,
    interruptHandler: host.interrupted,
  });
  const pending = new Map<number, number>();
  const state: PendingState = { bytes: 0 };
  // Allocate one reusable undefined handle outside per-turn scopes so host callbacks
  // never accumulate handles during long turns and park() can dispose it before snapshotting.
  const undefinedHandle = vm.getUndefined();
  try {
    const { main, settle, mainToken, settleToken } = vm.withScope((scope) => {
      const call = vm.newFunction("call", makeCallHandler(undefinedHandle, pending, state, host));
      const output = vm.newFunction("output", makeOutputHandler(undefinedHandle, host));
      const handles = vm.callFunction(
        vm.evalCode(bootstrap),
        undefinedHandle,
        vm.newString(program.code),
        vm.newString(JSON.stringify(program.input ?? null)),
        vm.newString(JSON.stringify(names)),
        call,
        output,
      );
      const main = scope.escape(handles.getProp("main"));
      const settle = scope.escape(handles.getProp("settle"));
      return {
        main,
        settle,
        mainToken: vm.exportHandle(main),
        settleToken: vm.exportHandle(settle),
      };
    });
    return makeSession({
      vm,
      main,
      settle,
      undefinedHandle,
      mainToken,
      settleToken,
      memoryLimit,
      pending,
      state,
      host,
      restored: false,
    });
  } catch (error) {
    const normalized = normalizeVmError(error);
    undefinedHandle.dispose();
    vm.dispose();
    throw normalized;
  }
}

export async function restoreVm(
  wasm: WebAssembly.Module,
  parked: ParkedVm,
  host: VmHost,
): Promise<VmSession> {
  const memory = parked.compressed
    ? ownBuffer(zstdDecompressSync(parked.snapshot.memory))
    : parked.snapshot.memory;
  const vm = await QuickJS.restore(
    { ...parked.snapshot, memory },
    {
      wasm,
      memoryLimit: parked.memoryLimit,
      maxStackSize: MAX_STACK_SIZE,
      interruptHandler: host.interrupted,
    },
  );
  const pending = new Map<number, number>(parked.pendingBytes);
  const state: PendingState = { bytes: 0 };
  for (const bytes of pending.values()) {
    state.bytes += bytes;
  }
  const undefinedHandle = vm.getUndefined();
  try {
    vm.registerHostCallback("call", makeCallHandler(undefinedHandle, pending, state, host));
    vm.registerHostCallback("output", makeOutputHandler(undefinedHandle, host));
    const main = vm.importHandle(parked.mainToken);
    const settle = vm.importHandle(parked.settleToken);
    return makeSession({
      vm,
      main,
      settle,
      undefinedHandle,
      mainToken: parked.mainToken,
      settleToken: parked.settleToken,
      memoryLimit: parked.memoryLimit,
      pending,
      state,
      host,
      restored: true,
    });
  } catch (error) {
    const normalized = normalizeVmError(error);
    undefinedHandle.dispose();
    vm.dispose();
    throw normalized;
  }
}

export async function runVm(
  wasm: WebAssembly.Module,
  program: Program,
  host: Bridge,
): Promise<VmValue> {
  const session = await startVm(wasm, program, host.names, host);
  try {
    let outcome = await session.drain();
    while (outcome.status === "suspended") {
      const response = await host.replies.next();
      if (response.done) {
        throw new Error("Host disconnected");
      }
      outcome = await session.deliver([response.value]);
    }
    if (outcome.status === "failed") {
      throw outcome.error;
    }
    return outcome.value;
  } finally {
    session.dispose();
  }
}
