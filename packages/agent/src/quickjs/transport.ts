import { Worker } from "node:worker_threads";
import type { Schema } from "effect";
import type { HostCommand, OwnedReply, WorkerBootstrap } from "./protocol.js";
import type { Program, Reply, WasmModules } from "./vm.js";

export function launchWorker(wasm: WasmModules) {
  const slots = new Int32Array(new SharedArrayBuffer(8));
  const workerData: WorkerBootstrap = { wasm, slots };
  // Node rejects --input-type when loading a worker from a file.
  const inline = process.execArgv.some(
    (arg) => arg === "--input-type" || arg.startsWith("--input-type="),
  );
  const worker = new Worker(new URL("./worker.js", import.meta.url), {
    workerData,
    ...(inline && { execArgv: [] }),
  });
  return { worker, slots };
}

function captureJson(value: Schema.Json) {
  return typeof value === "object" && value !== null ? structuredClone(value) : value;
}

export function captureProgram({ code, input, memoryLimit }: Program): Program {
  return {
    code,
    ...(input !== undefined && { input: captureJson(input) }),
    ...(memoryLimit !== undefined && { memoryLimit }),
  };
}

// The binding may immediately reuse its bytes. Only transfer the pool's copy.
export function captureReply(reply: Reply): OwnedReply {
  if ("error" in reply) {
    return structuredClone(reply);
  }
  const { id, value, bytes } = reply;
  return { id, value: captureJson(value), ...(bytes && { bytes: new Uint8Array(bytes) }) };
}

export function send(worker: Worker, command: HostCommand) {
  const transfer: Array<ArrayBuffer> = [];
  if (command.type === "restore") {
    transfer.push(command.parked.snapshot.memory.buffer);
  }
  if ("replies" in command) {
    for (const reply of command.replies) {
      if ("bytes" in reply && reply.bytes) {
        transfer.push(reply.bytes.buffer);
      }
    }
  }
  worker.postMessage(command, transfer);
}
