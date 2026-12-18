import { parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { parseJson } from "../json.js";
import { notificationBytes } from "./protocol.js";
import type { HostCommand, WorkerBootstrap, WorkerMessage } from "./protocol.js";
import { ExecutionReference, restoreVm, startVm } from "./vm.js";
import type { VmHost, VmSession, VmTurnOutcome } from "./vm.js";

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

  // Only this worker consumes credits; the host never blocks on guest output.
  function reserve() {
    for (;;) {
      if (isCancelled() || Atomics.load(slots, 0) < 0) {
        throw new Error("Interrupted");
      }
      const available = Atomics.load(slots, 0);
      if (available === 0) {
        Atomics.wait(slots, 0, 0);
        continue;
      }
      if (Atomics.compareExchange(slots, 0, available, available - 1) === available) {
        return;
      }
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
        reserve();
        post({ type: "notify", turnId: activeTurnId, message: text });
        return;
      }
      if (kind === "image") {
        if (Buffer.byteLength(text) > 16_384) {
          throw new RangeError("Image reference is too large");
        }
        reserve();
        post({ type: "image", turnId: activeTurnId, source: parseJson(text) });
        return;
      }
      for (let i = 0; i < text.length;) {
        reserve();
        const buffer = new Uint8Array(Math.min(65_536, 3 * (text.length - i)));
        const { read, written } = encoder.encodeInto(text.slice(i), buffer);
        i += read;
        const data = buffer.subarray(0, written);
        post({ type: "output", turnId: activeTurnId, data }, [data.buffer]);
      }
    },
  };

  async function runTurn(turnId: number, execute: () => Promise<VmTurnOutcome>) {
    activeTurnId = turnId;
    if (isCancelled()) {
      dropSession();
      post({ type: "cancelled", turnId });
      return;
    }
    try {
      const outcome = await execute();
      if (Atomics.load(slots, 1) >= turnId) {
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
        post({
          type: "failure",
          turnId,
          name: outcome.error.name,
          message: outcome.error.message,
        });
        return;
      }
      // oxlint-disable-next-line @nkzw/no-instanceof -- A guest JSON object with an id is not a handle.
      if (outcome.value instanceof ExecutionReference) {
        post({ type: "reference", turnId, id: outcome.value.id });
      } else {
        post({ type: "complete", turnId, value: outcome.value });
      }
    } catch (error) {
      dropSession();
      if (Atomics.load(slots, 1) >= turnId) {
        post({ type: "cancelled", turnId });
        return;
      }
      const failure = error instanceof Error ? error : new Error(String(error));
      post({ type: "failure", turnId, name: failure.name, message: failure.message });
    }
  }

  async function handleCommand(cmd: HostCommand) {
    switch (cmd.type) {
      case "start":
        dropSession();
        await runTurn(cmd.turnId, async () => {
          session = await startVm(wasm, cmd.program, cmd.names, host);
          return session.drain();
        });
        break;
      case "restore":
        dropSession();
        await runTurn(cmd.turnId, async () => {
          session = await restoreVm(wasm, cmd.parked, host);
          return session.deliver(cmd.replies);
        });
        break;
      case "deliver":
        await runTurn(cmd.turnId, () => {
          if (!session) {
            throw new Error("Missing VM session for delivery");
          }
          return session.deliver(cmd.replies);
        });
        break;
      case "evict": {
        if (!session) {
          throw new Error("Missing VM session to park");
        }
        const parked = session.park();
        session = undefined;
        post({ type: "parked", parked }, [parked.snapshot.memory.buffer]);
        break;
      }
      case "drop":
        dropSession();
        post({ type: "dropped" });
        break;
    }
  }

  // Dispatch through a drained queue rather than an async generator so idle
  // workers hold no stack frame referencing the previous command's payload.
  const queue: Array<HostCommand> = [];
  const fatal = Promise.withResolvers<never>();
  let draining = false;
  let failed = false;

  function failWorker(error: unknown) {
    if (failed) {
      return;
    }
    failed = true;
    queue.length = 0;
    dropSession();
    port.close();
    fatal.reject(error);
  }

  async function drainQueue() {
    if (draining || failed) {
      return;
    }
    draining = true;
    try {
      while (!failed) {
        const next = queue.shift();
        if (!next) {
          break;
        }
        await handleCommand(next);
      }
    } catch (error) {
      failWorker(error);
    } finally {
      draining = false;
    }
  }

  port.on("message", (cmd: HostCommand) => {
    if (failed) {
      return;
    }
    queue.push(cmd);
    void drainQueue();
  });
  port.once("messageerror", failWorker);
  post({ type: "ready" });
  await fatal.promise;
}

if (!parentPort) {
  throw new Error("QuickJS requires a worker");
}
// oxlint-disable-next-line typescript/no-unsafe-argument -- launch passes WorkerBootstrap through Node’s untyped workerData.
await run(parentPort, workerData);
