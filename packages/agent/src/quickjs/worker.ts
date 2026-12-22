import { parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { parseJson } from "../json.js";
import { notificationBytes, releaseCredit, reserveCredit } from "./protocol.js";
import type { HostCommand, WorkerBootstrap, WorkerMessage } from "./protocol.js";
import { ExecutionReference, StructuredValue, openVm } from "./vm.js";
import type { VmHost, VmSession } from "./vm.js";

async function run(port: MessagePort, { wasm, slots }: WorkerBootstrap) {
  const post = (message: WorkerMessage, transfer?: Array<ArrayBuffer>) => {
    if (transfer) {
      port.postMessage(message, transfer);
    } else {
      port.postMessage(message);
    }
  };
  const encoder = new TextEncoder();
  let session: VmSession | undefined;
  let activeTurnId = 0;

  const isCancelled = () => Atomics.load(slots, 1) >= activeTurnId;

  function dropSession() {
    session?.dispose();
    session = undefined;
  }

  // Only a published message can earn an acknowledgement. A failed
  // serialization must give its credit back even if the guest catches it.
  function publish(message: WorkerMessage, transfer?: Array<ArrayBuffer>) {
    reserveCredit(slots);
    try {
      post(message, transfer);
    } catch (error) {
      releaseCredit(slots);
      throw error;
    }
  }

  const host: VmHost = {
    call: (request) => {
      if (!isCancelled()) {
        post({ type: "call", turnId: activeTurnId, request });
      }
    },
    interrupted: isCancelled,
    output(text, kind) {
      if (kind === "notify") {
        if (Buffer.byteLength(text) > notificationBytes) {
          throw new RangeError("Notification exceeds 32 KiB");
        }
        publish({ type: "notify", turnId: activeTurnId, message: text });
        return;
      }
      if (kind === "image") {
        if (Buffer.byteLength(text) > 16_384) {
          throw new RangeError("Image reference is too large");
        }
        publish({ type: "image", turnId: activeTurnId, source: parseJson(text) });
        return;
      }
      for (let i = 0; i < text.length;) {
        const buffer = new Uint8Array(Math.min(65_536, 3 * (text.length - i)));
        const { read, written } = encoder.encodeInto(text.slice(i), buffer);
        i += read;
        const data = buffer.subarray(0, written);
        publish({ type: "output", turnId: activeTurnId, data }, [data.buffer]);
      }
    },
  };

  async function handleCommand(cmd: HostCommand) {
    if (cmd.type === "drop") {
      dropSession();
      post({ type: "dropped" });
      return;
    }
    if (cmd.type === "evict") {
      if (!session) {
        throw new Error("Missing VM session to park");
      }
      const parked = session.park();
      session = undefined;
      post({ type: "parked", parked }, [parked.snapshot.memory.buffer]);
      return;
    }

    const { turnId } = cmd;
    activeTurnId = turnId;
    try {
      if (isCancelled()) {
        dropSession();
        post({ type: "cancelled", turnId });
        return;
      }
      if (cmd.type !== "deliver") {
        session = await openVm(wasm, cmd, host);
      }
      if (!session) {
        throw new Error("Missing VM session for delivery");
      }
      const outcome = await session.advance(cmd.type === "start" ? [] : cmd.replies);
      if (isCancelled()) {
        dropSession();
        post({ type: "cancelled", turnId });
        return;
      }
      if (outcome.status === "suspended") {
        post({ type: "suspended", turnId });
        return;
      }
      session = undefined;
      if (outcome.status === "failed") {
        throw outcome.error;
      }
      // oxlint-disable-next-line @nkzw/no-instanceof -- A guest JSON object with an id is not a handle.
      if (outcome.value instanceof ExecutionReference) {
        post({ type: "reference", turnId, id: outcome.value.id });
        // oxlint-disable-next-line @nkzw/no-instanceof -- Only the VM decoder creates the out-of-band envelope.
      } else if (outcome.value instanceof StructuredValue) {
        const { metadata, data } = outcome.value;
        post({ type: "structured", turnId, metadata, data }, [data.buffer]);
      } else {
        const { value } = outcome;
        post(
          { type: "complete", turnId, value },
          ArrayBuffer.isView(value) ? [value.buffer] : undefined,
        );
      }
    } catch (error) {
      dropSession();
      const failure = error instanceof Error ? error : new Error(String(error));
      post({ type: "failure", turnId, name: failure.name, message: failure.message });
    }
  }

  // The host sends the next command only after a terminal response to this
  // one. Leave no suspended iterator holding the last payload while idle.
  const fatal = Promise.withResolvers<never>();
  port.on("message", (cmd: HostCommand) => {
    void handleCommand(cmd).catch(fatal.reject);
  });
  port.once("messageerror", fatal.reject);
  post({ type: "ready" });
  try {
    await fatal.promise;
  } finally {
    dropSession();
    port.close();
  }
}

if (!parentPort) {
  throw new Error("QuickJS requires a worker");
}
// oxlint-disable-next-line typescript/no-unsafe-argument -- launch passes WorkerBootstrap through Node’s untyped workerData.
await run(parentPort, workerData);
