import { on } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { parseJson } from "../json.js";
import { notificationBytes } from "./protocol.js";
import type { Message, WorkerInput } from "./protocol.js";
import { ExecutionReference, runVm } from "./vm.js";
import type { Reply } from "./vm.js";

async function run(port: MessagePort, { wasm, program, names, slots }: WorkerInput) {
  const post = (message: Message) => port.postMessage(message);
  const encoder = new TextEncoder();
  const messages = on(port, "message");
  async function* replies(): AsyncGenerator<Reply> {
    for await (const [reply] of messages) {
      yield reply;
    }
  }
  // Only this worker can consume a slot. The supervisor never blocks on a write.
  function reserve() {
    while (Atomics.load(slots, 0) === 0) {
      Atomics.wait(slots, 0, 0);
    }
    if (Atomics.sub(slots, 0, 1) < 0) {
      throw new Error("Interrupted");
    }
  }
  try {
    const value = await runVm(wasm, program, {
      names,
      call: (request) => post({ type: "call", request }),
      replies: replies(),
      interrupted: () => Atomics.load(slots, 0) < 0,
      output(text, kind) {
        if (kind === "notify") {
          if (Buffer.byteLength(text) > notificationBytes) {
            throw new RangeError("Notification exceeds 32 KiB");
          }
          reserve();
          post({ type: "notify", message: text });
          return;
        }
        if (kind === "image") {
          if (Buffer.byteLength(text) > 16_384) {
            throw new RangeError("Image reference is too large");
          }
          reserve();
          post({ type: "image", source: parseJson(text) });
          return;
        }
        for (let i = 0; i < text.length;) {
          reserve();
          const buffer = new Uint8Array(Math.min(65_536, 3 * (text.length - i)));
          const { read, written } = encoder.encodeInto(text.slice(i), buffer);
          i += read;
          const data = buffer.subarray(0, written);
          port.postMessage({ type: "output", data } satisfies Message, [data.buffer]);
        }
      },
    });
    // oxlint-disable-next-line @nkzw/no-instanceof -- A guest JSON object with an id is not a handle.
    if (value instanceof ExecutionReference) {
      post({ type: "reference", id: value.id });
    } else {
      post({ type: "complete", value });
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    post({ type: "failure", name: failure.name, message: failure.message });
  } finally {
    port.close();
  }
}

if (!parentPort) {
  throw new Error("QuickJS requires a worker");
}
// oxlint-disable-next-line typescript/no-unsafe-argument -- launch passes WorkerInput through Node’s untyped workerData.
await run(parentPort, workerData);
