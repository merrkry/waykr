import { on } from "node:events";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { Message, WorkerInput } from "./protocol.js";
import { runVm, type Reply } from "./vm.js";

async function run(port: MessagePort, { wasm, program, names, slots }: WorkerInput) {
  const post = (message: Message) => port.postMessage(message);
  const encoder = new TextEncoder();
  const messages = on(port, "message");
  async function* replies(): AsyncGenerator<Reply> {
    for await (const [reply] of messages) yield reply;
  }
  try {
    const value = await runVm(wasm, program, {
      names,
      call: (request) => post({ type: "call", request }),
      replies: replies(),
      interrupted: () => Atomics.load(slots, 0) < 0,
      output(text) {
        // Only this worker can consume a slot. The supervisor never blocks on a write.
        for (let i = 0; i < text.length;) {
          while (Atomics.load(slots, 0) === 0) Atomics.wait(slots, 0, 0);
          if (Atomics.sub(slots, 0, 1) < 0) throw new Error("Interrupted");
          const buffer = new Uint8Array(Math.min(65536, 3 * (text.length - i)));
          const { read, written } = encoder.encodeInto(text.slice(i), buffer);
          i += read;
          const data = buffer.subarray(0, written);
          port.postMessage({ type: "output", data } satisfies Message, [data.buffer]);
        }
      },
    });
    post({ type: "complete", value });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    post({ type: "failure", name: failure.name, message: failure.message });
  } finally {
    port.close();
  }
}

if (!parentPort) throw new Error("QuickJS requires a worker");
await run(parentPort, workerData);
