import { on } from "node:events";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { Message, WorkerInput } from "./protocol.js";
import { ExecutionReference, runVm, type Reply } from "./vm.js";

async function run(port: MessagePort, { wasm, program, names, slots }: WorkerInput) {
  const post = (message: Message) => port.postMessage(message);
  const encoder = new TextEncoder();
  const messages = on(port, "message");
  async function* replies(): AsyncGenerator<Reply> {
    for await (const [reply] of messages) yield reply;
  }
  // Only this worker can consume a slot. The supervisor never blocks on a write.
  function reserve() {
    while (Atomics.load(slots, 0) === 0) Atomics.wait(slots, 0, 0);
    if (Atomics.sub(slots, 0, 1) < 0) throw new Error("Interrupted");
  }
  try {
    const value = await runVm(wasm, program, {
      names,
      call: (request) => post({ type: "call", request }),
      replies: replies(),
      interrupted: () => Atomics.load(slots, 0) < 0,
      output(text, kind) {
        if (kind === "notify") {
          if (Buffer.byteLength(text) > 4096)
            throw new RangeError("Notification exceeds 4096 bytes");
          reserve();
          post({ type: "notify", message: text });
          return;
        }
        if (kind === "image") {
          if (Buffer.byteLength(text) > 16384) throw new RangeError("Image reference is too large");
          reserve();
          post({ type: "image", source: JSON.parse(text) });
          return;
        }
        for (let i = 0; i < text.length;) {
          reserve();
          const buffer = new Uint8Array(Math.min(65536, 3 * (text.length - i)));
          const { read, written } = encoder.encodeInto(text.slice(i), buffer);
          i += read;
          const data = buffer.subarray(0, written);
          port.postMessage({ type: "output", data } satisfies Message, [data.buffer]);
        }
      },
    });
    if (value instanceof ExecutionReference) post({ type: "reference", id: value.id });
    else post({ type: "complete", value });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    post({ type: "failure", name: failure.name, message: failure.message });
  } finally {
    port.close();
  }
}

if (!parentPort) throw new Error("QuickJS requires a worker");
await run(parentPort, workerData);
