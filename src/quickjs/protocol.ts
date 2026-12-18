import type { Schema } from "effect";
import type { Call, Program } from "./vm.js";

export const notificationBytes = 32 * 1024;

export interface WorkerInput {
  wasm: WebAssembly.Module;
  program: Program;
  names: Array<string>;
  // Available output slots. A negative count asks the VM to stop.
  slots: Int32Array<SharedArrayBuffer>;
}

export type Message =
  | { type: "call"; request: Call }
  | { type: "output"; data: Uint8Array }
  | { type: "notify"; message: string }
  | { type: "image"; source: Schema.Json }
  | { type: "reference"; id: number }
  | { type: "complete"; value: Schema.Json | Uint8Array }
  | { type: "failure"; name?: string; message: string };
