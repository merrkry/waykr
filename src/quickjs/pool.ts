import { Worker } from "node:worker_threads";
import { Effect } from "effect";
import { outputCredits } from "./protocol.js";
import type { HostCommand, WorkerBootstrap, WorkerMessage } from "./protocol.js";
import type { ParkedVm, Program, Reply } from "./vm.js";

const maxTurnIdBeforeRecycle = 1_000_000_000;

export type PoolPriority = "normal" | "management";

export interface PoolOptions {
  /** Number of warm empty workers retained while idle. */
  warmWorkers?: number;
  /** Idle hold time before snapshotting a suspended VM when no other work is queued. */
  parkDelayMs?: number;
  /** Brief hot-reply grace window while normal work is queued within a VM's affinity quantum. */
  queuedHoldMs?: number;
  /** Maximum continuous worker affinity for a chattering VM while normal work is queued. */
  quantumMs?: number;
  /** Wait threshold before spawning an overflow worker for normal queued work. */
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
  readonly priority: PoolPriority;
  state: ExecutionState;
  pendingReplies: Array<Reply>;
  readyForReplies: boolean;
  onMessage: (message: ExecutionMessage) => void;
}

type WorkerState =
  | { kind: "booting" }
  | { kind: "empty" }
  | { kind: "busy"; exec: ExecutionEntry; turnId: number; since: number }
  | { kind: "holding"; exec: ExecutionEntry; since: number; shortHold: boolean }
  | { kind: "evicting"; exec: ExecutionEntry; since: number }
  | { kind: "dropping"; exec: ExecutionEntry; since: number }
  | { kind: "dead" };

interface PoolWorker {
  readonly worker: Worker;
  readonly slots: Int32Array<SharedArrayBuffer>;
  readonly exited: Promise<void>;
  state: WorkerState;
  quantumStart: number;
  nextTurnId: number;
  parkTimer: ReturnType<typeof setTimeout> | undefined;
  shrinkTimer: ReturnType<typeof setTimeout> | undefined;
  cancelTimer: ReturnType<typeof setTimeout> | undefined;
}

const defaults: Required<PoolOptions> = {
  warmWorkers: 1,
  parkDelayMs: 50,
  queuedHoldMs: 2,
  quantumMs: 10,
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

// Snapshot mutable host payloads at handoff, matching immediate postMessage ownership.
export function cloneProgram(program: Program): Program {
  return {
    code: String(program.code),
    ...(program.input !== undefined && {
      input:
        program.input !== null && typeof program.input === "object"
          ? structuredClone(program.input)
          : program.input,
    }),
    ...(program.memoryLimit !== undefined && { memoryLimit: program.memoryLimit }),
  };
}

function cloneReply(reply: Reply): Reply {
  if ("error" in reply) {
    return {
      ...reply,
      ...(reply.details && { details: { ...reply.details } }),
    };
  }
  return {
    id: reply.id,
    value:
      reply.value !== null && typeof reply.value === "object"
        ? structuredClone(reply.value)
        : reply.value,
    ...(reply.bytes && { bytes: new Uint8Array(reply.bytes) }),
  };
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
  const terminating = new Set<Promise<void>>();
  const priorityQueue: Array<ExecutionEntry> = [];
  const runQueue: Array<ExecutionEntry> = [];
  const executions = new Set<ExecutionEntry>();
  let cachedWasm: WebAssembly.Module | undefined;
  // Tracks how long the current front of runQueue has stalled without a dispatch.
  let headWaitingSince: number | undefined;
  let overflowTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  const hasQueued = () => priorityQueue.length > 0 || runQueue.length > 0;

  function clearWorkerTimers(entry: PoolWorker) {
    entry.parkTimer = clearTimer(entry.parkTimer);
    entry.shrinkTimer = clearTimer(entry.shrinkTimer);
    entry.cancelTimer = clearTimer(entry.cancelTimer);
  }

  function clearOverflowTimer() {
    overflowTimer = clearTimer(overflowTimer);
  }

  function enqueue(exec: ExecutionEntry) {
    if (exec.priority === "management") {
      priorityQueue.push(exec);
    } else {
      if (!runQueue.length) {
        headWaitingSince = performance.now();
      }
      runQueue.push(exec);
    }
  }

  function dequeue(): ExecutionEntry | undefined {
    const urgent = priorityQueue.shift();
    if (urgent) {
      return urgent;
    }
    const next = runQueue.shift();
    headWaitingSince = runQueue.length ? performance.now() : undefined;
    return next;
  }

  function removeQueued(exec: ExecutionEntry) {
    const queue = exec.priority === "management" ? priorityQueue : runQueue;
    const index = queue.indexOf(exec);
    if (index < 0) {
      return;
    }
    queue.splice(index, 1);
    if (queue === runQueue) {
      headWaitingSince = runQueue.length
        ? index === 0
          ? performance.now()
          : headWaitingSince
        : undefined;
    }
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

    const failureReason = reason ?? "QuickJS worker terminated unexpectedly";
    // A worker that died before reaching ready indicates a bootstrap failure.
    // Fail currently queued work instead of respawning in an infinite loop.
    const failedQueued =
      previous.kind === "booting" && !closed
        ? [...priorityQueue.splice(0), ...runQueue.splice(0)]
        : [];
    if (failedQueued.length) {
      headWaitingSince = undefined;
    }

    const terminated = entry.worker
      .terminate()
      .then(
        () => entry.exited,
        () => entry.exited,
      )
      .finally(() => {
        terminating.delete(terminated);
      });
    terminating.add(terminated);

    const settleAfterExit = () => {
      for (const queued of failedQueued) {
        if (queued.state.status !== "done") {
          finishExecution(queued, { type: "failure", turnId: 0, message: failureReason });
        }
      }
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
            message: failureReason,
          });
        }
      }
    };
    void terminated.then(settleAfterExit);

    if (!failedQueued.length) {
      schedule();
    }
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
    entry.state = { kind: "evicting", exec, since: performance.now() };
    exec.state = { status: "evicting", worker: entry };
    postCommand(entry, { type: "evict" });
  }

  function dropWorker(entry: PoolWorker, exec: ExecutionEntry) {
    clearWorkerTimers(entry);
    entry.state = { kind: "dropping", exec, since: performance.now() };
    entry.cancelTimer = setTimeout(() => {
      entry.cancelTimer = undefined;
      void killWorker(entry);
    }, config.cancelGraceMs);
    entry.cancelTimer.unref?.();
    postCommand(entry, { type: "drop" });
  }

  function schedulePark(
    entry: PoolWorker,
    exec: ExecutionEntry,
    delayMs: number,
    shortHold: boolean,
  ) {
    entry.parkTimer = clearTimer(entry.parkTimer);
    if (entry.state.kind === "holding") {
      entry.state.shortHold = shortHold;
    }
    entry.parkTimer = setTimeout(() => {
      entry.parkTimer = undefined;
      if (entry.state.kind === "holding" && entry.state.exec === exec) {
        evictWorker(entry);
      }
    }, delayMs);
    entry.parkTimer.unref?.();
  }

  function dispatch(entry: PoolWorker, exec: ExecutionEntry) {
    clearWorkerTimers(entry);
    const now = performance.now();
    const turnId = ++entry.nextTurnId;
    Atomics.store(entry.slots, 0, outputCredits);
    const previous = exec.state;
    entry.quantumStart = now;
    entry.state = { kind: "busy", exec, turnId, since: now };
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

  function quantumExpired(entry: PoolWorker, now: number) {
    return now - entry.quantumStart >= config.quantumMs;
  }

  function maybeDeliver(exec: ExecutionEntry) {
    if (!exec.readyForReplies || !exec.pendingReplies.length) {
      return;
    }
    if (exec.state.status === "holding") {
      const { worker: entry } = exec.state;
      const now = performance.now();
      if (priorityQueue.length > 0 || (runQueue.length > 0 && quantumExpired(entry, now))) {
        evictWorker(entry);
        return;
      }
      clearWorkerTimers(entry);
      const replies = exec.pendingReplies.splice(0);
      const turnId = ++entry.nextTurnId;
      Atomics.store(entry.slots, 0, outputCredits);
      entry.state = { kind: "busy", exec, turnId, since: now };
      exec.state = { status: "running", worker: entry, turnId };
      exec.readyForReplies = false;
      postCommand(entry, { type: "deliver", turnId, replies });
      return;
    }
    if (exec.state.status === "parked") {
      exec.state = { status: "queued_restore", parked: exec.state.parked };
      enqueue(exec);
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
        const now = performance.now();
        entry.state = { kind: "holding", exec, since: now, shortHold: false };
        exec.state = { status: "holding", worker: entry };
        if (priorityQueue.length > 0 || (runQueue.length > 0 && quantumExpired(entry, now))) {
          evictWorker(entry);
        } else if (runQueue.length > 0) {
          // Allow an immediate reply to stay hot within this VM's quantum without
          // thrashing snapshots, but park quickly if the host call is genuinely slow.
          schedulePark(entry, exec, config.queuedHoldMs, true);
        } else {
          schedulePark(entry, exec, config.parkDelayMs, false);
        }
        exec.onMessage(message);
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
    let worker: Worker;
    try {
      worker = new Worker(new URL("./worker.js", import.meta.url), {
        workerData,
        ...(inline && { execArgv: [] }),
      });
    } catch (error) {
      const queued = [...priorityQueue.splice(0), ...runQueue.splice(0)];
      headWaitingSince = undefined;
      for (const exec of queued) {
        finishExecution(exec, { type: "failure", turnId: 0, message: String(error) });
      }
      return;
    }
    const exited = Promise.withResolvers<void>();
    const entry: PoolWorker = {
      worker,
      slots,
      exited: exited.promise,
      state: { kind: "booting" },
      quantumStart: performance.now(),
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
    if (closed || !hasQueued()) {
      return;
    }

    // 1. Reuse any empty warm workers immediately, serving management work first.
    while (hasQueued()) {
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
      const next = dequeue();
      if (next) {
        dispatch(empty, next);
      }
    }
    if (!hasQueued()) {
      return;
    }

    let bootingWorkers = 0;
    for (const w of workers) {
      if (w.state.kind === "booting") {
        bootingWorkers++;
      }
    }

    // 2. Management work gets independent capacity immediately instead of
    //    waiting on ordinary CPU loops or potentially slow large-heap evictions.
    if (priorityQueue.length > bootingWorkers) {
      spawnWorker();
      return;
    }
    if (bootingWorkers > 0 || !runQueue.length) {
      return;
    }

    // 3. First worker spawns immediately; otherwise prompt idle holding workers
    //    to park (respecting short hot-reply affinity within their quantum).
    if (workers.size === 0) {
      spawnWorker();
      return;
    }
    const now = performance.now();
    let evictingOrDropping = 0;
    for (const w of workers) {
      if (w.state.kind === "evicting" || w.state.kind === "dropping") {
        evictingOrDropping++;
      }
    }
    let toPrompt = runQueue.length - evictingOrDropping;
    for (const w of workers) {
      if (toPrompt <= 0) {
        break;
      }
      if (w.state.kind === "holding") {
        if (quantumExpired(w, now)) {
          evictWorker(w);
        } else if (!w.state.shortHold) {
          schedulePark(w, w.state.exec, config.queuedHoldMs, true);
        }
        toPrompt--;
      }
    }

    // 4. Keep the overflow timer active even during eviction so a huge snapshot
    //    or busy loop cannot stall unrelated queued work past overflowDelayMs.
    let minBlockedMs = Infinity;
    for (const w of workers) {
      if (
        w.state.kind === "busy" ||
        w.state.kind === "evicting" ||
        w.state.kind === "dropping" ||
        w.state.kind === "holding"
      ) {
        minBlockedMs = Math.min(minBlockedMs, now - w.state.since);
      }
    }
    const headWaitMs = headWaitingSince === undefined ? 0 : now - headWaitingSince;
    const remaining = Math.min(
      config.overflowDelayMs - minBlockedMs,
      config.overflowDelayMs - headWaitMs,
    );
    if (remaining <= 0) {
      spawnWorker();
      return;
    }
    overflowTimer = setTimeout(
      () => {
        overflowTimer = undefined;
        schedule();
      },
      Math.max(1, Math.ceil(remaining)),
    );
    overflowTimer.unref?.();
  }

  function submit(
    wasm: WebAssembly.Module,
    program: Program,
    names: Array<string>,
    onMessage: (message: ExecutionMessage) => void,
    priority: PoolPriority = "normal",
  ): ExecutionHandle {
    cachedWasm ??= wasm;
    let snapshot: Program | undefined;
    let cloneError: string | undefined;
    if (!closed) {
      try {
        snapshot = cloneProgram(program);
      } catch (error) {
        cloneError = String(error);
      }
    }
    const exec: ExecutionEntry = {
      priority,
      state:
        snapshot !== undefined
          ? { status: "queued_start", program: snapshot, names: [...names] }
          : { status: "done" },
      pendingReplies: [],
      readyForReplies: false,
      onMessage,
    };
    if (closed) {
      onMessage({ type: "failure", turnId: 0, message: "QuickJS worker pool closed" });
    } else if (cloneError !== undefined) {
      onMessage({ type: "failure", turnId: 0, message: cloneError });
    } else {
      executions.add(exec);
      enqueue(exec);
      schedule();
    }

    function cancel(): Promise<void> {
      const current = exec.state;
      if (current.status === "done") {
        return Promise.resolve();
      }
      if (current.status === "cancelling") {
        return current.done.promise;
      }
      if (current.status === "queued_start" || current.status === "queued_restore") {
        removeQueued(exec);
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
    }

    return {
      reply(reply: Reply) {
        if (exec.state.status === "done" || exec.state.status === "cancelling") {
          return;
        }
        let cloned: Reply;
        try {
          cloned = cloneReply(reply);
        } catch (error) {
          onMessage({ type: "failure", turnId: 0, message: String(error) });
          void cancel();
          return;
        }
        exec.pendingReplies.push(cloned);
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
      cancel,
    };
  }

  function shutdownAsync(): Promise<void> {
    if (closing) {
      return closing;
    }
    closed = true;
    clearOverflowTimer();
    headWaitingSince = undefined;
    const queued = [...priorityQueue.splice(0), ...runQueue.splice(0)];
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
    closing = Promise.all([...[...workers].map((entry) => killWorker(entry)), ...terminating]).then(
      () => undefined,
    );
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
      queued: priorityQueue.length + runQueue.length,
    };
  }

  return { submit, shutdown, stats };
});

export type QuickJSPool = Effect.Success<ReturnType<typeof makeQuickJSPool>>;
