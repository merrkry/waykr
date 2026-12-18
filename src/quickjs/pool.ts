import { Worker } from "node:worker_threads";
import { Effect } from "effect";
import { outputCredits } from "./protocol.js";
import type { HostCommand, WorkerBootstrap, WorkerMessage } from "./protocol.js";
import type { ParkedVm, Program, Reply } from "./vm.js";

const maxTurnIdBeforeRecycle = 1_000_000_000;

export interface PoolOptions {
  /** Number of warm empty workers retained while idle. */
  warmWorkers?: number;
  /** Idle hold time before snapshotting a suspended VM to free its worker. */
  parkDelayMs?: number;
  /** Continuous busy time across all workers before spawning an overflow worker. */
  overflowDelayMs?: number;
  /** Idle time before terminating excess empty workers above warmWorkers. */
  idleShrinkMs?: number;
  /** Grace period for cooperative interrupt before forcing worker termination. */
  cancelGraceMs?: number;
}

export type ExecutionMessage =
  | Extract<WorkerMessage, { type: "call" | "output" | "notify" | "image" | "suspended" }>
  | Extract<WorkerMessage, { type: "reference" | "complete" | "failure" }>;

export interface ExecutionHandle {
  reply(this: void, reply: Reply): void;
  ack(this: void, turnId: number): void;
  onSuspended(this: void): void;
  cancel(this: void): Promise<void>;
}

type ExecutionState =
  | { status: "queued_start"; program: Program; names: Array<string> }
  | { status: "running"; worker: PoolWorker; turnId: number }
  | { status: "holding"; worker: PoolWorker }
  | { status: "evicting"; worker: PoolWorker }
  | { status: "parked"; parked: ParkedVm }
  | { status: "queued_restore"; parked: ParkedVm }
  | { status: "cancelling"; done: PromiseWithResolvers<void> }
  | { status: "done" };

interface ExecutionEntry {
  state: ExecutionState;
  pendingReplies: Array<Reply>;
  readyForReplies: boolean;
  onMessage: (message: ExecutionMessage) => void;
}

type WorkerState =
  | { kind: "booting" }
  | { kind: "empty" }
  | { kind: "busy"; exec: ExecutionEntry; turnId: number; busySince: number }
  | { kind: "holding"; exec: ExecutionEntry }
  | { kind: "evicting"; exec: ExecutionEntry }
  | { kind: "dropping"; exec: ExecutionEntry }
  | { kind: "dead" };

interface PoolWorker {
  readonly worker: Worker;
  readonly slots: Int32Array<SharedArrayBuffer>;
  readonly exited: Promise<void>;
  state: WorkerState;
  nextTurnId: number;
  parkTimer: ReturnType<typeof setTimeout> | undefined;
  shrinkTimer: ReturnType<typeof setTimeout> | undefined;
  cancelTimer: ReturnType<typeof setTimeout> | undefined;
}

const defaults: Required<PoolOptions> = {
  warmWorkers: 1,
  parkDelayMs: 50,
  overflowDelayMs: 15,
  idleShrinkMs: 1000,
  cancelGraceMs: 500,
};

function clearTimer(timer: ReturnType<typeof setTimeout> | undefined) {
  if (timer !== undefined) {
    clearTimeout(timer);
  }
  return undefined;
}

function releaseCredit(slots: Int32Array<SharedArrayBuffer>) {
  for (;;) {
    const current = Atomics.load(slots, 0);
    if (current < 0) {
      return;
    }
    if (Atomics.compareExchange(slots, 0, current, current + 1) === current) {
      Atomics.notify(slots, 0, 1);
      return;
    }
  }
}

export const makeQuickJSPool = Effect.fn("makeQuickJSPool")(function* (options: PoolOptions = {}) {
  const config = { ...defaults, ...options };
  const workers = new Set<PoolWorker>();
  const runQueue: Array<ExecutionEntry> = [];
  const executions = new Set<ExecutionEntry>();
  let cachedWasm: WebAssembly.Module | undefined;
  let overflowTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  function clearWorkerTimers(entry: PoolWorker) {
    entry.parkTimer = clearTimer(entry.parkTimer);
    entry.shrinkTimer = clearTimer(entry.shrinkTimer);
    entry.cancelTimer = clearTimer(entry.cancelTimer);
  }

  function clearOverflowTimer() {
    overflowTimer = clearTimer(overflowTimer);
  }

  function finishExecution(exec: ExecutionEntry, message?: ExecutionMessage) {
    const previous = exec.state;
    exec.state = { status: "done" };
    exec.pendingReplies.length = 0;
    executions.delete(exec);
    if (previous.status === "cancelling") {
      previous.done.resolve();
      return;
    }
    if (message) {
      exec.onMessage(message);
    }
  }

  function postCommand(entry: PoolWorker, command: HostCommand, transfer?: Array<ArrayBuffer>) {
    try {
      if (transfer) {
        entry.worker.postMessage(command, transfer);
      } else {
        entry.worker.postMessage(command);
      }
      return true;
    } catch (error) {
      void killWorker(entry, String(error));
      return false;
    }
  }

  function killWorker(entry: PoolWorker, reason?: string): Promise<void> {
    if (entry.state.kind === "dead") {
      return entry.exited;
    }
    const previous = entry.state;
    entry.state = { kind: "dead" };
    clearWorkerTimers(entry);
    workers.delete(entry);
    // Wake any blocked Atomics.wait and signal interrupt before termination.
    Atomics.store(entry.slots, 1, 2_147_483_647);
    Atomics.store(entry.slots, 0, -1);
    Atomics.notify(entry.slots, 0);
    if (
      previous.kind === "busy" ||
      previous.kind === "holding" ||
      previous.kind === "evicting" ||
      previous.kind === "dropping"
    ) {
      const { exec } = previous;
      if (exec.state.status === "cancelling") {
        finishExecution(exec);
      } else if (exec.state.status !== "done") {
        finishExecution(exec, {
          type: "failure",
          turnId: previous.kind === "busy" ? previous.turnId : 0,
          message: reason ?? "QuickJS worker terminated unexpectedly",
        });
      }
    }
    const terminated = entry.worker.terminate().then(
      () => entry.exited,
      () => entry.exited,
    );
    schedule();
    return terminated;
  }

  function markEmpty(entry: PoolWorker) {
    if (entry.state.kind === "dead") {
      return;
    }
    clearWorkerTimers(entry);
    if (closed || entry.nextTurnId >= maxTurnIdBeforeRecycle) {
      void killWorker(entry);
      return;
    }
    entry.state = { kind: "empty" };
    if (workers.size > config.warmWorkers) {
      entry.shrinkTimer = setTimeout(() => {
        entry.shrinkTimer = undefined;
        if (entry.state.kind === "empty" && workers.size > config.warmWorkers) {
          void killWorker(entry);
        }
      }, config.idleShrinkMs);
      entry.shrinkTimer.unref?.();
    }
  }

  function evictWorker(entry: PoolWorker) {
    if (entry.state.kind !== "holding") {
      return;
    }
    const { exec } = entry.state;
    clearWorkerTimers(entry);
    entry.state = { kind: "evicting", exec };
    exec.state = { status: "evicting", worker: entry };
    postCommand(entry, { type: "evict" });
  }

  function dropWorker(entry: PoolWorker, exec: ExecutionEntry) {
    clearWorkerTimers(entry);
    entry.state = { kind: "dropping", exec };
    entry.cancelTimer = setTimeout(() => {
      entry.cancelTimer = undefined;
      void killWorker(entry);
    }, config.cancelGraceMs);
    entry.cancelTimer.unref?.();
    postCommand(entry, { type: "drop" });
  }

  function dispatch(entry: PoolWorker, exec: ExecutionEntry) {
    clearWorkerTimers(entry);
    const turnId = ++entry.nextTurnId;
    Atomics.store(entry.slots, 0, outputCredits);
    const previous = exec.state;
    entry.state = { kind: "busy", exec, turnId, busySince: performance.now() };
    exec.state = { status: "running", worker: entry, turnId };
    exec.readyForReplies = false;

    if (previous.status === "queued_start") {
      postCommand(entry, {
        type: "start",
        turnId,
        program: previous.program,
        names: previous.names,
      });
      return;
    }
    if (previous.status === "queued_restore") {
      const replies = exec.pendingReplies.splice(0);
      postCommand(entry, { type: "restore", turnId, parked: previous.parked, replies }, [
        previous.parked.snapshot.memory.buffer,
      ]);
    }
  }

  function maybeDeliver(exec: ExecutionEntry) {
    if (!exec.readyForReplies || !exec.pendingReplies.length) {
      return;
    }
    if (exec.state.status === "holding") {
      const { worker: entry } = exec.state;
      clearWorkerTimers(entry);
      const replies = exec.pendingReplies.splice(0);
      const turnId = ++entry.nextTurnId;
      Atomics.store(entry.slots, 0, outputCredits);
      entry.state = { kind: "busy", exec, turnId, busySince: performance.now() };
      exec.state = { status: "running", worker: entry, turnId };
      exec.readyForReplies = false;
      postCommand(entry, { type: "deliver", turnId, replies });
      return;
    }
    if (exec.state.status === "parked") {
      exec.state = { status: "queued_restore", parked: exec.state.parked };
      runQueue.push(exec);
      schedule();
    }
  }

  function handleMessage(entry: PoolWorker, message: WorkerMessage) {
    if (entry.state.kind === "dead") {
      return;
    }
    switch (message.type) {
      case "ready": {
        if (entry.state.kind === "booting") {
          markEmpty(entry);
          schedule();
        }
        return;
      }
      case "call":
      case "output":
      case "notify":
      case "image": {
        if (entry.state.kind !== "busy" || entry.state.turnId !== message.turnId) {
          return;
        }
        const { exec } = entry.state;
        if (exec.state.status === "running") {
          exec.onMessage(message);
        }
        return;
      }
      case "suspended": {
        if (entry.state.kind !== "busy" || entry.state.turnId !== message.turnId) {
          return;
        }
        const { exec } = entry.state;
        if (exec.state.status === "cancelling") {
          dropWorker(entry, exec);
          return;
        }
        entry.state = { kind: "holding", exec };
        exec.state = { status: "holding", worker: entry };
        exec.onMessage(message);
        entry.parkTimer = setTimeout(() => {
          entry.parkTimer = undefined;
          if (entry.state.kind === "holding" && entry.state.exec === exec) {
            evictWorker(entry);
          }
        }, config.parkDelayMs);
        entry.parkTimer.unref?.();
        schedule();
        return;
      }
      case "reference":
      case "complete":
      case "failure":
      case "cancelled": {
        if (entry.state.kind !== "busy" || entry.state.turnId !== message.turnId) {
          return;
        }
        const { exec } = entry.state;
        markEmpty(entry);
        if (message.type === "cancelled" || exec.state.status === "cancelling") {
          finishExecution(exec);
        } else {
          finishExecution(exec, message);
        }
        schedule();
        return;
      }
      case "parked": {
        if (entry.state.kind !== "evicting") {
          return;
        }
        const { exec } = entry.state;
        markEmpty(entry);
        if (exec.state.status === "cancelling") {
          finishExecution(exec);
        } else if (exec.state.status === "evicting") {
          exec.state = { status: "parked", parked: message.parked };
          maybeDeliver(exec);
        }
        schedule();
        return;
      }
      case "dropped": {
        if (entry.state.kind !== "dropping") {
          return;
        }
        const { exec } = entry.state;
        markEmpty(entry);
        finishExecution(exec);
        schedule();
        return;
      }
    }
  }

  function spawnWorker() {
    if (closed || !cachedWasm) {
      return;
    }
    const slots = new Int32Array(new SharedArrayBuffer(8));
    slots[0] = outputCredits;
    slots[1] = 0;
    // Node rejects --input-type when loading a worker from a file.
    const inline = process.execArgv.some(
      (arg) => arg === "--input-type" || arg.startsWith("--input-type="),
    );
    const workerData: WorkerBootstrap = { wasm: cachedWasm, slots };
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData,
      ...(inline && { execArgv: [] }),
    });
    const exited = Promise.withResolvers<void>();
    const entry: PoolWorker = {
      worker,
      slots,
      exited: exited.promise,
      state: { kind: "booting" },
      nextTurnId: 0,
      parkTimer: undefined,
      shrinkTimer: undefined,
      cancelTimer: undefined,
    };
    workers.add(entry);
    worker.on("message", (message: WorkerMessage) => handleMessage(entry, message));
    worker.once("error", (error) => {
      void killWorker(entry, String(error));
    });
    worker.once("exit", (code) => {
      exited.resolve();
      if (entry.state.kind !== "dead") {
        void killWorker(entry, `QuickJS worker exited before completion (${code})`);
      }
    });
  }

  function schedule() {
    clearOverflowTimer();
    if (closed || !runQueue.length) {
      return;
    }

    // 1. Reuse any empty warm workers immediately.
    while (runQueue.length) {
      let empty: PoolWorker | undefined;
      for (const w of workers) {
        if (w.state.kind === "empty") {
          empty = w;
          break;
        }
      }
      if (!empty) {
        break;
      }
      const next = runQueue.shift();
      if (next) {
        dispatch(empty, next);
      }
    }
    if (!runQueue.length) {
      return;
    }

    // 2. Evict idle holding workers to snapshots before spawning new threads.
    let pendingWorkers = 0;
    for (const w of workers) {
      if (
        w.state.kind === "booting" ||
        w.state.kind === "evicting" ||
        w.state.kind === "dropping"
      ) {
        pendingWorkers++;
      }
    }
    let needed = runQueue.length - pendingWorkers;
    for (const w of workers) {
      if (needed <= 0) {
        break;
      }
      if (w.state.kind === "holding") {
        evictWorker(w);
        pendingWorkers++;
        needed--;
      }
    }
    if (pendingWorkers > 0) {
      return;
    }

    // 3. First worker spawns immediately; overflow workers spawn once all
    // existing busy workers have been continuously occupied for overflowDelayMs.
    if (workers.size === 0) {
      spawnWorker();
      return;
    }
    const now = performance.now();
    let minBusyMs = Infinity;
    for (const w of workers) {
      if (w.state.kind === "busy") {
        minBusyMs = Math.min(minBusyMs, now - w.state.busySince);
      }
    }
    if (minBusyMs >= config.overflowDelayMs) {
      spawnWorker();
      return;
    }
    const wait = Math.max(1, Math.ceil(config.overflowDelayMs - minBusyMs));
    overflowTimer = setTimeout(() => {
      overflowTimer = undefined;
      schedule();
    }, wait);
    overflowTimer.unref?.();
  }

  function submit(
    wasm: WebAssembly.Module,
    program: Program,
    names: Array<string>,
    onMessage: (message: ExecutionMessage) => void,
  ): ExecutionHandle {
    cachedWasm ??= wasm;
    const exec: ExecutionEntry = {
      state: { status: "queued_start", program, names },
      pendingReplies: [],
      readyForReplies: false,
      onMessage,
    };
    if (closed) {
      exec.state = { status: "done" };
      onMessage({ type: "failure", turnId: 0, message: "QuickJS worker pool closed" });
    } else {
      executions.add(exec);
      runQueue.push(exec);
      schedule();
    }

    return {
      reply(reply: Reply) {
        if (exec.state.status === "done" || exec.state.status === "cancelling") {
          return;
        }
        exec.pendingReplies.push(reply);
        maybeDeliver(exec);
      },
      ack(turnId: number) {
        if (exec.state.status === "running" && exec.state.turnId === turnId) {
          releaseCredit(exec.state.worker.slots);
        }
      },
      onSuspended() {
        if (exec.state.status === "done" || exec.state.status === "cancelling") {
          return;
        }
        exec.readyForReplies = true;
        maybeDeliver(exec);
      },
      cancel(): Promise<void> {
        const current = exec.state;
        if (current.status === "done") {
          return Promise.resolve();
        }
        if (current.status === "cancelling") {
          return current.done.promise;
        }
        if (current.status === "queued_start" || current.status === "queued_restore") {
          const index = runQueue.indexOf(exec);
          if (index >= 0) {
            runQueue.splice(index, 1);
          }
          finishExecution(exec);
          return Promise.resolve();
        }
        if (current.status === "parked") {
          finishExecution(exec);
          return Promise.resolve();
        }
        const done = Promise.withResolvers<void>();
        exec.state = { status: "cancelling", done };
        exec.pendingReplies.length = 0;

        if (current.status === "holding") {
          dropWorker(current.worker, exec);
          return done.promise;
        }
        if (current.status === "evicting") {
          const entry = current.worker;
          entry.cancelTimer = setTimeout(() => {
            entry.cancelTimer = undefined;
            void killWorker(entry);
          }, config.cancelGraceMs);
          entry.cancelTimer.unref?.();
          return done.promise;
        }
        // Running on a worker: interrupt cooperatively via Atomics, with hard terminate fallback.
        const { worker: entry, turnId } = current;
        Atomics.store(entry.slots, 1, turnId);
        Atomics.store(entry.slots, 0, -1);
        Atomics.notify(entry.slots, 0);
        entry.cancelTimer = setTimeout(() => {
          entry.cancelTimer = undefined;
          void killWorker(entry);
        }, config.cancelGraceMs);
        entry.cancelTimer.unref?.();
        return done.promise;
      },
    };
  }

  function shutdownAsync(): Promise<void> {
    if (closing) {
      return closing;
    }
    closed = true;
    clearOverflowTimer();
    const queued = runQueue.splice(0);
    for (const exec of queued) {
      finishExecution(exec, {
        type: "failure",
        turnId: 0,
        message: "QuickJS worker pool closed",
      });
    }
    for (const exec of executions) {
      if (exec.state.status === "parked") {
        finishExecution(exec, {
          type: "failure",
          turnId: 0,
          message: "QuickJS worker pool closed",
        });
      }
    }
    closing = Promise.all([...workers].map((entry) => killWorker(entry))).then(() => undefined);
    return closing;
  }

  const shutdown = Effect.promise(() => shutdownAsync());
  yield* Effect.addFinalizer(() => shutdown);

  function stats() {
    let busy = 0;
    let holding = 0;
    for (const w of workers) {
      if (w.state.kind === "busy") {
        busy++;
      } else if (w.state.kind === "holding") {
        holding++;
      }
    }
    let parked = 0;
    for (const exec of executions) {
      if (exec.state.status === "parked") {
        parked++;
      }
    }
    return {
      workers: workers.size,
      busy,
      holding,
      parked,
      queued: runQueue.length,
    };
  }

  return { submit, shutdown, stats };
});

export type QuickJSPool = Effect.Success<ReturnType<typeof makeQuickJSPool>>;
