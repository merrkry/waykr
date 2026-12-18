import { Worker } from "node:worker_threads";
import { Effect } from "effect";
import { outputCredits } from "./protocol.js";
import type { HostCommand, WorkerBootstrap, WorkerMessage } from "./protocol.js";
import { loadWasm } from "./vm.js";
import type { ParkedVm, Program, Reply } from "./vm.js";

const maxTurnIdBeforeRecycle = 1_000_000_000;
const preparedBrand = Symbol("PreparedProgram");
const poolClosedMessage = "QuickJS worker pool closed";

const doneHandle: ExecutionHandle = {
  reply() {},
  ack() {},
  onSuspended() {},
  cancel: () => Promise.resolve(),
};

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

export interface PreparedProgram {
  readonly [preparedBrand]: true;
  readonly program: Program;
}

export type ExecutionMessage = Exclude<
  WorkerMessage,
  { type: "ready" | "parked" | "dropped" | "cancelled" }
>;

export interface ExecutionHandle {
  reply(this: void, reply: Reply): void;
  ack(this: void, turnId: number): void;
  onSuspended(this: void): void;
  cancel(this: void): Promise<void>;
}

type QueuedWork =
  | { readonly kind: "start"; readonly program: Program; readonly names: Array<string> }
  | { readonly kind: "restore"; readonly parked: ParkedVm };

// While an execution is attached to a worker, worker.state is the single source
// of truth for its active phase (busy, holding, evicting, or dropping).
type ExecutionState =
  | { readonly status: "queued"; readonly work: QueuedWork }
  | { readonly status: "attached"; readonly worker: PoolWorker }
  | { readonly status: "parked"; readonly parked: ParkedVm }
  | { readonly status: "done" };

type OwnedReply =
  | Extract<Reply, { error: string }>
  | (Omit<Extract<Reply, { value: unknown }>, "bytes"> & { bytes?: Uint8Array<ArrayBuffer> });

interface ExecutionEntry {
  readonly priority: PoolPriority;
  readonly onMessage: (message: ExecutionMessage) => void;
  state: ExecutionState;
  pendingReplies: Array<OwnedReply>;
  readyForReplies: boolean;
  cancelling: PromiseWithResolvers<void> | undefined;
}

type WorkerState =
  | { readonly kind: "booting" }
  | { readonly kind: "empty" }
  | {
      readonly kind: "busy";
      readonly exec: ExecutionEntry;
      readonly turnId: number;
      readonly since: number;
    }
  | {
      readonly kind: "holding";
      readonly exec: ExecutionEntry;
      readonly since: number;
      shortHold: boolean;
    }
  | { readonly kind: "evicting"; readonly exec: ExecutionEntry; readonly since: number }
  | { readonly kind: "dropping"; readonly exec: ExecutionEntry; readonly since: number }
  | { readonly kind: "dead" };

type AttachedWorkerState = Extract<WorkerState, { readonly exec: ExecutionEntry }>;

function isAttached(state: WorkerState): state is AttachedWorkerState {
  return "exec" in state;
}

interface PoolWorker {
  readonly worker: Worker;
  readonly slots: Int32Array<SharedArrayBuffer>;
  readonly exited: Promise<void>;
  state: WorkerState;
  quantumStart: number;
  nextTurnId: number;
  // A worker is in one state at a time, so one timer covers park, shrink, or cancel grace.
  timer: ReturnType<typeof setTimeout> | undefined;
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

function cloneJson<T>(value: T): T {
  return value !== null && typeof value === "object" ? structuredClone(value) : value;
}

/** Snapshot caller-owned program fields once at the submission boundary. */
export function prepareProgram(program: Program): PreparedProgram {
  return {
    [preparedBrand]: true,
    program: {
      code: String(program.code),
      ...(program.input !== undefined && { input: cloneJson(program.input) }),
      ...(program.memoryLimit !== undefined && { memoryLimit: program.memoryLimit }),
    },
  };
}

function isPrepared(value: Program | PreparedProgram): value is PreparedProgram {
  return preparedBrand in value;
}

function cloneReply(reply: Reply): OwnedReply {
  if ("error" in reply) {
    return {
      ...reply,
      ...(reply.details && { details: { ...reply.details } }),
    };
  }
  return {
    id: reply.id,
    value: cloneJson(reply.value),
    ...(reply.bytes && { bytes: new Uint8Array(reply.bytes) }),
  };
}

function replyBuffers(replies: ReadonlyArray<OwnedReply>): Array<ArrayBuffer> {
  const buffers: Array<ArrayBuffer> = [];
  for (const reply of replies) {
    if ("value" in reply && reply.bytes) {
      buffers.push(reply.bytes.buffer);
    }
  }
  return buffers;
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

function makeRunQueue<T extends { readonly priority: PoolPriority }>() {
  const priority: Array<T> = [];
  const normal: Array<T> = [];
  // Tracks how long the current front of the normal queue has stalled without a dispatch.
  let headWaitingSince: number | undefined;

  return {
    get priorityCount() {
      return priority.length;
    },
    get normalCount() {
      return normal.length;
    },
    get total() {
      return priority.length + normal.length;
    },
    headWaitMs(now: number) {
      return headWaitingSince === undefined ? 0 : now - headWaitingSince;
    },
    enqueue(item: T) {
      if (item.priority === "management") {
        priority.push(item);
        return;
      }
      if (!normal.length) {
        headWaitingSince = performance.now();
      }
      normal.push(item);
    },
    dequeue(): T | undefined {
      const urgent = priority.shift();
      if (urgent) {
        return urgent;
      }
      const next = normal.shift();
      headWaitingSince = normal.length ? performance.now() : undefined;
      return next;
    },
    remove(item: T) {
      const list = item.priority === "management" ? priority : normal;
      const index = list.indexOf(item);
      if (index < 0) {
        return;
      }
      list.splice(index, 1);
      if (list === normal) {
        headWaitingSince = normal.length
          ? index === 0
            ? performance.now()
            : headWaitingSince
          : undefined;
      }
    },
    drain() {
      headWaitingSince = undefined;
      return [...priority.splice(0), ...normal.splice(0)];
    },
  };
}

export const makeQuickJSPool = Effect.fn("makeQuickJSPool")(function* (options: PoolOptions = {}) {
  const config = { ...defaults, ...options };
  const workers = new Set<PoolWorker>();
  const terminating = new Set<Promise<void>>();
  const queue = makeRunQueue<ExecutionEntry>();
  const executions = new Set<ExecutionEntry>();
  let cachedWasm: WebAssembly.Module | undefined;
  let loadingWasm = false;
  let overflowTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  function setWorkerState(entry: PoolWorker, next: WorkerState) {
    entry.timer = clearTimer(entry.timer);
    entry.state = next;
  }

  function armWorkerTimer(entry: PoolWorker, ms: number, fn: () => void) {
    entry.timer = clearTimer(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      fn();
    }, ms);
    entry.timer.unref?.();
  }

  function armCancelGrace(entry: PoolWorker) {
    armWorkerTimer(entry, config.cancelGraceMs, () => {
      void terminateWorker(entry);
    });
  }

  function finishExecution(exec: ExecutionEntry, message?: ExecutionMessage) {
    if (exec.state.status === "done") {
      return;
    }
    const cancel = exec.cancelling;
    exec.state = { status: "done" };
    exec.pendingReplies.length = 0;
    exec.cancelling = undefined;
    executions.delete(exec);
    if (cancel) {
      cancel.resolve();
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
      void terminateWorker(entry, String(error));
      return false;
    }
  }

  // Every worker termination flows through here so shutdown and cancellation
  // never observe completion before the OS worker thread has exited.
  function terminateWorker(entry: PoolWorker, reason?: string): Promise<void> {
    if (entry.state.kind === "dead") {
      return entry.exited;
    }
    const previous = entry.state;
    setWorkerState(entry, { kind: "dead" });
    workers.delete(entry);
    Atomics.store(entry.slots, 1, 2_147_483_647);
    Atomics.store(entry.slots, 0, -1);
    Atomics.notify(entry.slots, 0);

    const failureReason = reason ?? "QuickJS worker terminated unexpectedly";
    // Dying before "ready" signals a bootstrap failure; fail queued work once
    // instead of spawning replacement workers in an infinite crash loop.
    const failedQueued = previous.kind === "booting" && !closed ? queue.drain() : [];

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

    void terminated.then(() => {
      for (const queued of failedQueued) {
        finishExecution(queued, { type: "failure", turnId: 0, message: failureReason });
      }
      if (isAttached(previous)) {
        const { exec } = previous;
        finishExecution(
          exec,
          exec.cancelling
            ? undefined
            : {
                type: "failure",
                turnId: previous.kind === "busy" ? previous.turnId : 0,
                message: failureReason,
              },
        );
      }
    });

    if (!failedQueued.length) {
      schedule();
    }
    return terminated;
  }

  function markEmpty(entry: PoolWorker) {
    if (entry.state.kind === "dead") {
      return;
    }
    if (closed || entry.nextTurnId >= maxTurnIdBeforeRecycle) {
      void terminateWorker(entry);
      return;
    }
    setWorkerState(entry, { kind: "empty" });
  }

  function shouldYield(entry: PoolWorker, now: number) {
    return (
      queue.priorityCount > 0 ||
      (queue.normalCount > 0 && now - entry.quantumStart >= config.quantumMs)
    );
  }

  function evictWorker(entry: PoolWorker) {
    if (entry.state.kind !== "holding") {
      return;
    }
    const { exec } = entry.state;
    setWorkerState(entry, { kind: "evicting", exec, since: performance.now() });
    postCommand(entry, { type: "evict" });
  }

  function dropWorker(entry: PoolWorker, exec: ExecutionEntry) {
    setWorkerState(entry, { kind: "dropping", exec, since: performance.now() });
    armCancelGrace(entry);
    postCommand(entry, { type: "drop" });
  }

  function armParkTimer(
    entry: PoolWorker,
    exec: ExecutionEntry,
    delayMs: number,
    shortHold: boolean,
  ) {
    if (entry.state.kind !== "holding" || entry.state.exec !== exec) {
      return;
    }
    entry.state.shortHold = shortHold;
    armWorkerTimer(entry, delayMs, () => {
      if (entry.state.kind === "holding" && entry.state.exec === exec) {
        evictWorker(entry);
      }
    });
  }

  function startTurn(
    entry: PoolWorker,
    exec: ExecutionEntry,
    makeCommand: (turnId: number) => { command: HostCommand; transfer?: Array<ArrayBuffer> },
    resetQuantum: boolean,
  ) {
    const now = performance.now();
    const turnId = ++entry.nextTurnId;
    Atomics.store(entry.slots, 0, outputCredits);
    if (resetQuantum) {
      entry.quantumStart = now;
    }
    setWorkerState(entry, { kind: "busy", exec, turnId, since: now });
    exec.state = { status: "attached", worker: entry };
    exec.readyForReplies = false;
    const { command, transfer } = makeCommand(turnId);
    postCommand(entry, command, transfer);
  }

  function dispatch(entry: PoolWorker, exec: ExecutionEntry) {
    if (exec.state.status !== "queued") {
      return;
    }
    const { work } = exec.state;
    if (work.kind === "start") {
      startTurn(
        entry,
        exec,
        (turnId) => ({
          command: { type: "start", turnId, program: work.program, names: work.names },
        }),
        true,
      );
      return;
    }
    const replies = exec.pendingReplies.splice(0);
    startTurn(
      entry,
      exec,
      (turnId) => ({
        command: { type: "restore", turnId, parked: work.parked, replies },
        transfer: [work.parked.snapshot.memory.buffer, ...replyBuffers(replies)],
      }),
      true,
    );
  }

  function maybeDeliver(exec: ExecutionEntry) {
    if (exec.cancelling || !exec.readyForReplies || !exec.pendingReplies.length) {
      return;
    }
    if (exec.state.status === "attached") {
      const { worker: entry } = exec.state;
      if (entry.state.kind !== "holding" || entry.state.exec !== exec) {
        return;
      }
      if (shouldYield(entry, performance.now())) {
        evictWorker(entry);
        return;
      }
      const replies = exec.pendingReplies.splice(0);
      const transfer = replyBuffers(replies);
      startTurn(
        entry,
        exec,
        (turnId) => ({
          command: { type: "deliver", turnId, replies },
          ...(transfer.length > 0 && { transfer }),
        }),
        false,
      );
      return;
    }
    if (exec.state.status === "parked") {
      exec.state = { status: "queued", work: { kind: "restore", parked: exec.state.parked } };
      queue.enqueue(exec);
      schedule();
    }
  }

  function handleMessage(entry: PoolWorker, message: WorkerMessage) {
    if (entry.state.kind === "dead") {
      return;
    }
    if (message.type === "ready") {
      if (entry.state.kind === "booting") {
        markEmpty(entry);
        schedule();
      }
      return;
    }
    if (message.type === "parked") {
      if (entry.state.kind !== "evicting") {
        return;
      }
      const { exec } = entry.state;
      markEmpty(entry);
      if (exec.cancelling) {
        finishExecution(exec);
      } else if (exec.state.status === "attached") {
        exec.state = { status: "parked", parked: message.parked };
        maybeDeliver(exec);
      }
      schedule();
      return;
    }
    if (message.type === "dropped") {
      if (entry.state.kind !== "dropping") {
        return;
      }
      const { exec } = entry.state;
      markEmpty(entry);
      finishExecution(exec);
      schedule();
      return;
    }
    if (entry.state.kind !== "busy" || entry.state.turnId !== message.turnId) {
      return;
    }
    const { exec } = entry.state;
    switch (message.type) {
      case "call":
      case "output":
      case "notify":
      case "image":
        if (!exec.cancelling && exec.state.status === "attached") {
          exec.onMessage(message);
        }
        return;
      case "suspended":
        if (exec.cancelling) {
          dropWorker(entry, exec);
          return;
        }
        setWorkerState(entry, {
          kind: "holding",
          exec,
          since: performance.now(),
          shortHold: false,
        });
        armParkTimer(entry, exec, config.parkDelayMs, false);
        // Reconcile queued work before notifying the guest so synchronous
        // replies cannot cut ahead of waiting executions after quantum expiry.
        schedule();
        exec.onMessage(message);
        return;
      case "reference":
      case "complete":
      case "failure":
      case "cancelled":
        markEmpty(entry);
        finishExecution(exec, message.type === "cancelled" ? undefined : message);
        schedule();
        return;
    }
  }

  function spawnWorker(): boolean {
    if (closed) {
      return false;
    }
    if (!cachedWasm) {
      if (loadingWasm) {
        return false;
      }
      loadingWasm = true;
      void loadWasm().then(
        (wasm) => {
          loadingWasm = false;
          cachedWasm = wasm;
          if (!closed) {
            schedule();
          }
        },
        (error: unknown) => {
          loadingWasm = false;
          for (const queued of queue.drain()) {
            finishExecution(queued, { type: "failure", turnId: 0, message: String(error) });
          }
        },
      );
      return false;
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
      for (const queued of queue.drain()) {
        finishExecution(queued, { type: "failure", turnId: 0, message: String(error) });
      }
      return false;
    }
    const exited = Promise.withResolvers<void>();
    const entry: PoolWorker = {
      worker,
      slots,
      exited: exited.promise,
      state: { kind: "booting" },
      quantumStart: performance.now(),
      nextTurnId: 0,
      timer: undefined,
    };
    workers.add(entry);
    worker.on("message", (message: WorkerMessage) => handleMessage(entry, message));
    worker.once("messageerror", (error) => {
      void terminateWorker(entry, String(error));
    });
    worker.once("error", (error) => {
      void terminateWorker(entry, String(error));
    });
    worker.once("exit", (code) => {
      exited.resolve();
      if (entry.state.kind !== "dead") {
        void terminateWorker(entry, `QuickJS worker exited before completion (${code})`);
      }
    });
    return true;
  }

  // Single owner of dispatch, eviction prompts, overflow spawning, and idle shrinking.
  function schedule() {
    overflowTimer = clearTimer(overflowTimer);
    if (closed) {
      return;
    }

    // 1. Dispatch queued work to empty workers, serving management first.
    for (const w of workers) {
      if (w.state.kind !== "empty") {
        continue;
      }
      const next = queue.dequeue();
      if (next) {
        dispatch(w, next);
      } else if (workers.size > config.warmWorkers && w.timer === undefined) {
        armWorkerTimer(w, config.idleShrinkMs, () => {
          if (w.state.kind === "empty" && workers.size > config.warmWorkers) {
            void terminateWorker(w);
          }
        });
      }
    }
    if (queue.total === 0) {
      return;
    }

    let bootingWorkers = Number(loadingWasm);
    for (const w of workers) {
      if (w.state.kind === "booting") {
        bootingWorkers++;
      }
    }

    // 2. Management work gets independent capacity immediately instead of
    //    waiting on ordinary CPU loops or slow large-heap evictions.
    for (let needed = queue.priorityCount - bootingWorkers; needed > 0; needed--) {
      if (!spawnWorker()) {
        return;
      }
    }
    if (queue.priorityCount > 0 || bootingWorkers > 0 || queue.normalCount === 0) {
      return;
    }

    // 3. First worker spawns immediately; otherwise prompt idle holding workers
    //    to park (respecting short hot-reply affinity within their quantum).
    if (workers.size === 0) {
      spawnWorker();
      return;
    }
    const now = performance.now();
    let freeing = 0;
    for (const w of workers) {
      if (w.state.kind === "evicting" || w.state.kind === "dropping") {
        freeing++;
      }
    }
    let toPrompt = queue.normalCount - freeing;
    for (const w of workers) {
      if (toPrompt <= 0) {
        break;
      }
      if (w.state.kind === "holding") {
        if (shouldYield(w, now)) {
          evictWorker(w);
        } else if (!w.state.shortHold) {
          armParkTimer(w, w.state.exec, config.queuedHoldMs, true);
        }
        toPrompt--;
      }
    }

    // 4. Measure blocked duration after eviction prompts (which reset since = now)
    //    so fast ~1.5 ms snapshots finish on the same worker while CPU loops or
    //    slow large-heap evictions trigger overflow after overflowDelayMs.
    let minBlockedMs = Infinity;
    let blockedWorkers = 0;
    for (const w of workers) {
      if (isAttached(w.state)) {
        const blockedMs = now - w.state.since;
        minBlockedMs = Math.min(minBlockedMs, blockedMs);
        if (blockedMs >= config.overflowDelayMs) {
          blockedWorkers++;
        }
      }
    }
    const remaining = Math.min(
      config.overflowDelayMs - minBlockedMs,
      config.overflowDelayMs - queue.headWaitMs(now),
    );
    if (remaining <= 0) {
      // First overflow spawns a single worker so one blocker behind fast tasks
      // never over-spawns; once multiple workers are simultaneously blocked,
      // ramp in parallel so CPU bursts do not serialize worker startups.
      const target = Math.min(queue.normalCount, blockedWorkers <= 1 ? 1 : blockedWorkers * 2);
      for (let i = 0; i < target; i++) {
        if (!spawnWorker()) {
          return;
        }
      }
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
    program: Program | PreparedProgram,
    names: Array<string>,
    onMessage: (message: ExecutionMessage) => void,
    priority: PoolPriority = "normal",
  ): ExecutionHandle {
    if (closed) {
      onMessage({ type: "failure", turnId: 0, message: poolClosedMessage });
      return doneHandle;
    }
    let captured: Program;
    try {
      captured = isPrepared(program) ? program.program : prepareProgram(program).program;
    } catch (error) {
      onMessage({ type: "failure", turnId: 0, message: String(error) });
      return doneHandle;
    }
    const exec: ExecutionEntry = {
      priority,
      onMessage,
      state: { status: "queued", work: { kind: "start", program: captured, names: [...names] } },
      pendingReplies: [],
      readyForReplies: false,
      cancelling: undefined,
    };
    executions.add(exec);
    queue.enqueue(exec);
    schedule();

    function cancel(): Promise<void> {
      if (exec.state.status === "done") {
        return Promise.resolve();
      }
      if (exec.cancelling) {
        return exec.cancelling.promise;
      }
      if (exec.state.status !== "attached") {
        if (exec.state.status === "queued") {
          queue.remove(exec);
        }
        finishExecution(exec);
        return Promise.resolve();
      }
      const done = Promise.withResolvers<void>();
      exec.cancelling = done;
      exec.pendingReplies.length = 0;

      const entry = exec.state.worker;
      switch (entry.state.kind) {
        case "holding":
          dropWorker(entry, exec);
          break;
        case "busy":
          Atomics.store(entry.slots, 1, entry.state.turnId);
          Atomics.store(entry.slots, 0, -1);
          Atomics.notify(entry.slots, 0);
          armCancelGrace(entry);
          break;
        case "evicting":
        case "dropping":
          armCancelGrace(entry);
          break;
        case "dead":
          // terminateWorker already owns settling exec once entry.exited resolves.
          break;
        case "booting":
        case "empty":
          finishExecution(exec);
          break;
      }
      return done.promise;
    }

    return {
      reply(reply: Reply) {
        if (exec.state.status === "done" || exec.cancelling) {
          return;
        }
        let cloned: OwnedReply;
        try {
          cloned = cloneReply(reply);
        } catch (error) {
          void cancel();
          onMessage({ type: "failure", turnId: 0, message: String(error) });
          return;
        }
        exec.pendingReplies.push(cloned);
        maybeDeliver(exec);
      },
      ack(turnId: number) {
        if (
          exec.state.status === "attached" &&
          exec.state.worker.state.kind === "busy" &&
          exec.state.worker.state.turnId === turnId
        ) {
          releaseCredit(exec.state.worker.slots);
        }
      },
      onSuspended() {
        if (exec.state.status === "done" || exec.cancelling) {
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
    overflowTimer = clearTimer(overflowTimer);
    queue.drain();
    for (const exec of executions) {
      if (exec.state.status !== "attached") {
        finishExecution(exec, { type: "failure", turnId: 0, message: poolClosedMessage });
      }
    }
    closing = Promise.all([
      ...[...workers].map((entry) => terminateWorker(entry, poolClosedMessage)),
      ...terminating,
    ]).then(() => undefined);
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
      queued: queue.total,
    };
  }

  return { submit, shutdown, stats };
});

export type QuickJSPool = Effect.Success<ReturnType<typeof makeQuickJSPool>>;
