import type { Schema } from "effect";
import type { Call, ParkedVm, Program, Reply, WasmModules } from "./vm.js";

export type OwnedReply = Reply<Uint8Array<ArrayBuffer>>;

export const vmMemoryLimit = 256 * 1024 * 1024;
export const notificationBytes = 32 * 1024;
export const outputCredits = 16;

export interface WorkerBootstrap {
  wasm: WasmModules;
  // slots[0]: available output credits (0..outputCredits, or -1 on cancel)
  // slots[1]: highest cancelled turnId on this worker (monotonic)
  slots: Int32Array<SharedArrayBuffer>;
}

export type HostCommand =
  | { type: "start"; turnId: number; program: Program; names: Array<string> }
  | { type: "restore"; turnId: number; parked: ParkedVm; replies: Array<OwnedReply> }
  | { type: "deliver"; turnId: number; replies: Array<OwnedReply> }
  | { type: "evict" }
  | { type: "drop" };

export type WorkerMessage =
  | { type: "ready" }
  | { type: "call"; turnId: number; request: Call }
  | { type: "output"; turnId: number; data: Uint8Array }
  | { type: "notify"; turnId: number; message: string }
  | { type: "image"; turnId: number; source: Schema.Json }
  | { type: "suspended"; turnId: number }
  | { type: "reference"; turnId: number; id: number }
  | { type: "structured"; turnId: number; metadata: string; data: Uint8Array }
  | { type: "complete"; turnId: number; value: Schema.Json | Uint8Array }
  | { type: "failure"; turnId: number; name?: string; message: string }
  | { type: "cancelled"; turnId: number }
  | { type: "parked"; parked: ParkedVm }
  | { type: "dropped" };

type Slots = WorkerBootstrap["slots"];

export function interrupt(slots: Slots, turnId: number) {
  Atomics.store(slots, 1, turnId);
  Atomics.store(slots, 0, -1);
  Atomics.notify(slots, 0);
}

// A single worker spends credits. Only the worker may wait.
export function reserveCredit(slots: Slots) {
  for (;;) {
    const available = Atomics.load(slots, 0);
    if (available < 0) {
      throw new Error("Interrupted");
    }
    if (available === 0) {
      Atomics.wait(slots, 0, 0);
    } else if (Atomics.compareExchange(slots, 0, available, available - 1) === available) {
      return;
    }
  }
}

export function releaseCredit(slots: Slots) {
  for (;;) {
    const available = Atomics.load(slots, 0);
    if (available < 0) {
      return;
    }
    if (Atomics.compareExchange(slots, 0, available, available + 1) === available) {
      Atomics.notify(slots, 0, 1);
      return;
    }
  }
}
