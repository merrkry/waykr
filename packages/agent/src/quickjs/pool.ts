import { Effect } from "effect";
import { makeResources, replyWindow } from "../resources.js";
import type { Resources } from "../resources.js";
import { interrupt, outputCredits, releaseCredit, vmMemoryLimit } from "./protocol.js";
import type { HostCommand, OwnedReply, WorkerMessage } from "./protocol.js";
import { defaults, RunQueue } from "./scheduler.js";
import type { PoolOptions, PoolPriority } from "./scheduler.js";
import { captureProgram, captureReply, launchWorker, send } from "./transport.js";
import { loadWasm } from "./vm.js";
import type { ParkedVm, Program, Reply, WasmModules } from "./vm.js";

const closedMessage = "QuickJS worker pool closed";
const lastTurn = 2_147_483_647;

export type ExecutionMessage = Exclude<
  WorkerMessage,
  { type: "ready" | "parked" | "dropped" | "cancelled" }
>;

type Receive = (message: ExecutionMessage) => void;

export interface ExecutionHandle {
  reply(this: void, reply: Reply): void;
  // A read-only binding can retry after draining instead of retaining a copy.
  tryResult(this: void, size: number, read: () => Reply): Effect.Effect<void> | undefined;
  ack(this: void, turnId: number): void;
  onSuspended(this: void): void;
  cancel(this: void): Promise<void>;
}

type Start = { type: "start"; program: Program; names: Array<string> };
type Work = Start | { type: "restore"; parked: ParkedVm };

interface Execution {
  readonly priority: PoolPriority;
  readonly receive: Receive;
  state:
    | { kind: "queued"; work: Work }
    | { kind: "attached"; slot: Slot }
    | { kind: "parked"; parked: ParkedVm }
    | { kind: "done" };
  replies: Array<OwnedReply>;
  queuedBytes: number;
  sentBytes: number;
  snapshotBytes: number;
  releaseVm: (() => void) | undefined;
  // The consumer must process all preceding calls and output before resuming.
  acknowledged: boolean;
  cancelling?: { done: PromiseWithResolvers<void>; timer: ReturnType<typeof setTimeout> };
}

type Phase =
  | { kind: "booting"; since: number }
  | { kind: "idle"; since: number }
  | { kind: "busy" | "holding" | "evicting" | "dropping"; exec: Execution; since: number }
  | { kind: "stopping"; exec: Execution | undefined; reason: string };

interface Slot extends ReturnType<typeof launchWorker> {
  phase: Phase;
  turnId: number;
  quantumStart: number;
}

function failure(message: string, turnId = 0): ExecutionMessage {
  return { type: "failure", turnId, message };
}

export const makeQuickJSPool = Effect.fn("makeQuickJSPool")(function* (
  options: PoolOptions = {},
  resources: Resources = makeResources(),
) {
  const config = { ...defaults, ...options };
  const slots = new Set<Slot>();
  const executions = new Set<Execution>();
  const queue = new RunQueue<Execution>(config);
  let wasm: WasmModules | undefined;
  let loading = false;
  let closing: PromiseWithResolvers<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduled = false;

  // Batch synchronous replies and submissions. Consumer callbacks may submit
  // or cancel work, but never re-enter a scheduling pass.
  function schedule() {
    if (!scheduled && !closing) {
      scheduled = true;
      queueMicrotask(dispatch);
    }
  }

  function window(exec: Execution) {
    return exec.priority === "reserved" ? resources.reservedReplies : resources.normalReplies;
  }

  function enqueue(exec: Execution, work: Work) {
    const bytes =
      work.type === "start" ? (work.program.memoryLimit ?? vmMemoryLimit) : work.parked.memoryLimit;
    exec.state = { kind: "queued", work };
    exec.releaseVm = resources.requestVm(bytes, exec.priority === "reserved", () => {
      if (!closing) {
        queue.add(exec, performance.now());
        schedule();
      }
    });
  }

  function finish(exec: Execution, message?: ExecutionMessage) {
    if (!executions.delete(exec)) {
      return;
    }
    exec.state = { kind: "done" };
    exec.replies.length = 0;
    exec.releaseVm?.();
    resources.releaseSnapshot(exec.snapshotBytes);
    window(exec).release(exec.queuedBytes + exec.sentBytes);
    if (exec.cancelling) {
      clearTimeout(exec.cancelling.timer);
      exec.cancelling.done.resolve();
    } else if (message) {
      exec.receive(message);
    }
  }

  function failQueue(reason: string) {
    for (const exec of queue.drain()) {
      finish(exec, failure(reason));
    }
  }

  function hasLiveWorker(excluding: Slot) {
    for (const other of slots) {
      if (other !== excluding && other.phase.kind !== "stopping") {
        return true;
      }
    }
    return false;
  }

  // A stopping worker still owns its execution. Only exit releases either
  // one, even if cancellation or shutdown arrives after a transport error.
  function stop(slot: Slot, reason: string) {
    const { phase } = slot;
    if (phase.kind === "stopping") {
      return;
    }
    slot.phase = { kind: "stopping", exec: "exec" in phase ? phase.exec : undefined, reason };
    interrupt(slot.slots, lastTurn);
    void slot.worker.terminate();
    if (phase.kind === "booting" && !hasLiveWorker(slot)) {
      failQueue(reason);
    }
    schedule();
  }

  function exited(slot: Slot, code: number) {
    const { phase } = slot;
    slots.delete(slot);
    const reason =
      phase.kind === "stopping"
        ? phase.reason
        : `QuickJS worker exited before completion (${code})`;
    if (phase.kind === "booting" && !hasLiveWorker(slot)) {
      failQueue(reason);
    } else if ("exec" in phase && phase.exec) {
      finish(phase.exec, failure(reason, slot.turnId));
    }
    if (closing && !slots.size) {
      closing.resolve();
    }
    schedule();
  }

  function launch(modules: WasmModules, now: number) {
    const slot: Slot = {
      ...launchWorker(modules),
      phase: { kind: "booting", since: now },
      turnId: 0,
      quantumStart: 0,
    };
    slots.add(slot);
    const fail = (error: unknown) => stop(slot, String(error));
    slot.worker.on("message", (message: WorkerMessage) => receive(slot, message));
    slot.worker.once("messageerror", fail);
    slot.worker.once("error", fail);
    slot.worker.once("exit", (code) => exited(slot, code));
  }

  function grow(count: number, now: number) {
    if (!wasm) {
      if (!loading) {
        loading = true;
        void loadWasm().then(
          (modules) => {
            loading = false;
            wasm = modules;
            schedule();
          },
          (error: unknown) => {
            loading = false;
            failQueue(String(error));
          },
        );
      }
      return;
    }
    try {
      for (let i = 0; i < count; i++) {
        launch(wasm, now);
      }
    } catch (error) {
      failQueue(String(error));
    }
  }

  function post(slot: Slot, command: HostCommand) {
    try {
      send(slot.worker, command);
    } catch (error) {
      stop(slot, String(error));
    }
  }

  function turn(slot: Slot, exec: Execution, work: Work | { type: "deliver" }, now: number) {
    const turnId = ++slot.turnId;
    if (work.type !== "deliver") {
      slot.quantumStart = now;
    }
    Atomics.store(slot.slots, 0, outputCredits);
    slot.phase = { kind: "busy", exec, since: now };
    exec.state = { kind: "attached", slot };
    exec.acknowledged = false;
    if (work.type === "start") {
      post(slot, { ...work, turnId });
    } else {
      const replies = exec.replies;
      exec.replies = [];
      exec.sentBytes = exec.queuedBytes;
      exec.queuedBytes = 0;
      post(slot, { ...work, turnId, replies });
      // Keep the parked image charged while a restore is waiting for a worker.
      resources.releaseSnapshot(exec.snapshotBytes);
      exec.snapshotBytes = 0;
    }
  }

  function resume(exec: Execution) {
    if (!exec.acknowledged || !exec.replies.length || exec.cancelling) {
      return;
    }
    if (exec.state.kind === "parked") {
      enqueue(exec, { type: "restore", parked: exec.state.parked });
    }
    schedule();
  }

  function idle(slot: Slot) {
    slot.phase = { kind: "idle", since: performance.now() };
    if (slot.turnId === lastTurn) {
      stop(slot, "QuickJS turn limit reached");
    }
    schedule();
  }

  function drop(slot: Slot, exec: Execution) {
    slot.phase = { kind: "dropping", exec, since: performance.now() };
    post(slot, { type: "drop" });
  }

  function receive(slot: Slot, message: WorkerMessage) {
    const { phase } = slot;
    if (!("turnId" in message)) {
      switch (message.type) {
        case "ready":
          if (phase.kind === "booting") {
            idle(slot);
          }
          return;
        case "parked":
          if (phase.kind === "evicting") {
            const { exec } = phase;
            idle(slot);
            if (exec.cancelling) {
              finish(exec);
            } else {
              const bytes = message.parked.snapshot.memory.byteLength;
              if (!resources.reserveSnapshot(bytes)) {
                finish(exec, failure("Host snapshot budget exceeded"));
                return;
              }
              exec.snapshotBytes = bytes;
              exec.releaseVm?.();
              exec.releaseVm = undefined;
              exec.state = { kind: "parked", parked: message.parked };
              resume(exec);
            }
          }
          return;
        case "dropped":
          if (phase.kind === "dropping") {
            idle(slot);
            finish(phase.exec);
          }
          return;
      }
    }
    if (phase.kind !== "busy" || slot.turnId !== message.turnId) {
      return;
    }
    const { exec } = phase;
    switch (message.type) {
      case "call":
      case "output":
      case "notify":
      case "image":
        if (!exec.cancelling) {
          exec.receive(message);
        }
        return;
      case "suspended":
        if (exec.cancelling) {
          drop(slot, exec);
        } else {
          slot.phase = { kind: "holding", exec, since: performance.now() };
          const sent = exec.sentBytes;
          exec.sentBytes = 0;
          window(exec).release(sent);
          schedule();
          exec.receive(message);
        }
        return;
      case "reference":
      case "structured":
      case "complete":
      case "failure":
      case "cancelled":
        idle(slot);
        finish(exec, message.type === "cancelled" ? undefined : message);
        return;
    }
  }

  // Only dispatch starts turns. Use one clock reading and one next deadline
  // for idle shrink, resident VMs and overflow, independent of cancel grace.
  function dispatch() {
    scheduled = false;
    clearTimeout(timer);
    if (closing) {
      return;
    }
    const now = performance.now();
    let wakeAt = Infinity;
    const bootingSince: Array<number> = [];
    let freeing = 0;
    let idleCount = 0;
    for (const slot of slots) {
      const { phase } = slot;
      switch (phase.kind) {
        case "stopping":
        case "busy":
        case "holding":
          break;
        case "booting":
          bootingSince.push(phase.since);
          break;
        case "dropping":
        case "evicting":
          freeing++;
          break;
        case "idle": {
          const exec = queue.take(now);
          if (exec?.state.kind === "queued") {
            turn(slot, exec, exec.state.work, now);
          } else if (++idleCount > config.warmWorkers) {
            const deadline = phase.since + config.idleShrinkMs;
            if (deadline <= now) {
              stop(slot, "Idle worker");
            } else {
              wakeAt = Math.min(wakeAt, deadline);
            }
          }
          break;
        }
      }
    }

    const occupied: Array<number> = [];
    let needed = queue.size - bootingSince.length - freeing;
    for (const slot of slots) {
      const { phase } = slot;
      if (phase.kind === "holding") {
        const { exec, since } = phase;
        const ready = exec.acknowledged && exec.replies.length > 0;
        // Keep the reserved VM resident even when the snapshot budget is
        // exhausted. Its script has a separate time limit.
        if (exec.priority === "reserved" && slot.turnId !== lastTurn) {
          if (ready) {
            turn(slot, exec, { type: "deliver" }, now);
          }
          continue;
        }
        const decision =
          slot.turnId === lastTurn
            ? { action: "evict" as const }
            : queue.resident(now, {
                since,
                quantumStart: slot.quantumStart,
                ready,
                needed: needed > 0,
                vmPressure: resources.hasVmWaiters(),
              });
        if (decision.action === "deliver") {
          turn(slot, exec, { type: "deliver" }, now);
        } else {
          needed--;
          if (decision.action === "evict") {
            slot.phase = { kind: "evicting", exec, since: now };
            post(slot, { type: "evict" });
          } else {
            wakeAt = Math.min(wakeAt, decision.wakeAt);
          }
        }
      }
      if ("since" in slot.phase && slot.phase.kind !== "idle" && slot.phase.kind !== "booting") {
        occupied.push(slot.phase.since);
      }
    }
    const capacity = queue.capacity(now, bootingSince, occupied);
    if (capacity.spawn) {
      grow(capacity.spawn, now);
    }
    wakeAt = Math.min(wakeAt, capacity.wakeAt);
    if (wakeAt < Infinity) {
      timer = setTimeout(schedule, Math.max(1, Math.ceil(wakeAt - performance.now())));
      timer.unref();
    }
  }

  function cancel(exec: Execution): Promise<void> {
    if (exec.cancelling) {
      return exec.cancelling.done.promise;
    }
    if (exec.state.kind !== "attached") {
      if (exec.state.kind === "queued") {
        queue.remove(exec, performance.now());
        schedule();
      }
      finish(exec);
      return Promise.resolve();
    }
    const { slot } = exec.state;
    const done = Promise.withResolvers<void>();
    const timer = setTimeout(
      () => stop(slot, "QuickJS cancellation timed out"),
      config.cancelGraceMs,
    );
    exec.cancelling = { done, timer };
    exec.replies.length = 0;
    if (slot.phase.kind === "holding") {
      drop(slot, exec);
    } else if (slot.phase.kind === "busy") {
      interrupt(slot.slots, slot.turnId);
    }
    return done.promise;
  }

  function handle(exec: Execution): ExecutionHandle {
    const budget = window(exec);
    const limit = Math.min(replyWindow, budget.limit);
    function fail(error: unknown) {
      void cancel(exec);
      exec.receive(failure(String(error)));
    }
    function offer(size: number, read: () => Reply, retry: boolean) {
      if (exec.state.kind === "done" || exec.cancelling) {
        return;
      }
      if (size > limit) {
        fail("QuickJS reply exceeds the byte limit");
        return;
      }
      if (size > limit - exec.queuedBytes - exec.sentBytes || !budget.reserve(size)) {
        if (retry) {
          return budget.drain();
        }
        // Never repeat a side effect or queue a second, unaccounted copy.
        fail("QuickJS reply budget exhausted");
        return;
      }
      exec.queuedBytes += size;
      try {
        exec.replies.push(captureReply(read()));
        resume(exec);
      } catch (error) {
        fail(error);
      }
    }
    return {
      tryResult: (size, read) => offer(size, read, true),
      reply(reply) {
        if (exec.state.kind === "done" || exec.cancelling) {
          return;
        }
        try {
          const size =
            "error" in reply
              ? Buffer.byteLength(JSON.stringify(reply))
              : Buffer.byteLength(JSON.stringify(reply.value)) + (reply.bytes?.byteLength ?? 0);
          offer(size, () => reply, false);
        } catch (error) {
          fail(error);
        }
      },
      ack(turnId) {
        if (exec.state.kind === "attached") {
          const { slot } = exec.state;
          if (slot.phase.kind === "busy" && slot.turnId === turnId) {
            releaseCredit(slot.slots);
          }
        }
      },
      onSuspended() {
        exec.acknowledged = true;
        resume(exec);
      },
      cancel: () => cancel(exec),
    };
  }

  // Capture at admission. Move the only copy into the queue when the
  // supervisor acquires its handle so a suspended fiber cannot retain it.
  function prepare(program: Program, names: Array<string>, priority: PoolPriority = "normal") {
    let work: Start | undefined = {
      type: "start",
      program: captureProgram(program),
      names: [...names],
    };
    return (receive: Receive) => {
      if (!work) {
        throw new Error("QuickJS program already submitted");
      }
      const exec: Execution = {
        priority,
        receive,
        state: { kind: "queued", work },
        replies: [],
        queuedBytes: 0,
        sentBytes: 0,
        snapshotBytes: 0,
        releaseVm: undefined,
        acknowledged: false,
      };
      const start = work;
      work = undefined;
      executions.add(exec);
      if (closing) {
        finish(exec, failure(closedMessage));
      } else {
        try {
          enqueue(exec, start);
        } catch (error) {
          finish(exec, failure(String(error)));
        }
      }
      return handle(exec);
    };
  }

  const shutdown = Effect.promise(() => {
    if (closing) {
      return closing.promise;
    }
    closing = Promise.withResolvers<void>();
    clearTimeout(timer);
    queue.drain();
    for (const exec of executions) {
      if (exec.state.kind !== "attached") {
        finish(exec, failure(closedMessage));
      }
    }
    for (const slot of slots) {
      stop(slot, closedMessage);
    }
    if (!slots.size) {
      closing.resolve();
    }
    return closing.promise;
  });
  yield* Effect.addFinalizer(() => shutdown);

  function stats() {
    const phases = [...slots].map((slot) => slot.phase.kind);
    return {
      workers: slots.size,
      busy: phases.filter((phase) => phase === "busy").length,
      holding: phases.filter((phase) => phase === "holding").length,
      parked: [...executions].filter((exec) => exec.state.kind === "parked").length,
      queued: queue.size,
    };
  }

  return { prepare, shutdown, stats };
});

export type QuickJSPool = Effect.Success<ReturnType<typeof makeQuickJSPool>>;
