import assert from "node:assert/strict";
import type { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { Deferred, Effect } from "effect";
import { makeQuickJSPool } from "#agent/quickjs/pool.js";
import type { ExecutionMessage, QuickJSPool } from "#agent/quickjs/pool.js";
import type { Program, Reply } from "#agent/quickjs/vm.js";
import { runScenario, testRuntime } from "./setup.js";

function submitPoolTask(
  pool: QuickJSPool,
  program: Program,
  names: Array<string> = [],
  onCall?: (
    request: { id: number; name: string; args: Array<unknown> },
    reply: (r: Reply) => void,
  ) => void,
) {
  const done = Promise.withResolvers<ExecutionMessage>();
  const submit = pool.prepare(program, names);
  const handle = submit((message) => {
    if (message.type === "output" || message.type === "notify" || message.type === "image") {
      handle.ack(message.turnId);
      return;
    }
    if (message.type === "suspended") {
      handle.onSuspended();
      return;
    }
    if (message.type === "call") {
      onCall?.(message.request, handle.reply);
      return;
    }
    done.resolve(message);
  });
  return { handle, done: done.promise };
}

const waitUntil = (check: () => boolean, label: string, timeoutMs = 5000) =>
  Effect.promise(async () => {
    const deadline = performance.now() + timeoutMs;
    while (!check()) {
      if (performance.now() > deadline) {
        throw new Error(`Timed out waiting for ${label}`);
      }
      await delay(10);
    }
  });

const poolScenario = Effect.gen(function* () {
  // A cancelled queue entry must never acquire a worker or invoke a binding.
  const cold = yield* makeQuickJSPool();
  let called = false;
  const queuedTask = submitPoolTask(cold, { code: "await mark()" }, ["mark"], () => {
    called = true;
  });
  const cancelled = queuedTask.handle.cancel();
  assert.equal(cold.stats().queued, 0);
  yield* Effect.promise(() => cancelled);
  assert.equal(called, false);
  assert.equal(cold.stats().workers, 0);
  yield* cold.shutdown;
  const refused = yield* Effect.promise(() => submitPoolTask(cold, { code: "return 1" }).done);
  assert.equal(refused.type, "failure");
  assert.match(refused.message, /closed/i);

  // Park 20 suspended scripts onto one warm worker and verify all resume cleanly.
  // Use a high overflowDelayMs here so ordinary host scheduling jitter cannot mask
  // single-worker multiplexing; overflow and shrinking are tested separately below.
  const singleWorkerPool = yield* makeQuickJSPool({
    warmWorkers: 1,
    parkDelayMs: 15,
    overflowDelayMs: 5000,
    idleShrinkMs: 50,
  });
  const waiters: Array<() => void> = [];
  const tasks = Array.from({ length: 20 }, (_, i) =>
    submitPoolTask(
      singleWorkerPool,
      { code: "return (await gate()) + input", input: i },
      ["gate"],
      (req, reply) => {
        waiters.push(() => reply({ id: req.id, value: 100 }));
      },
    ),
  );
  yield* waitUntil(
    () => waiters.length === 20 && singleWorkerPool.stats().parked === 20,
    "20 parked scripts",
  );
  assert.equal(singleWorkerPool.stats().workers, 1);
  assert.equal(singleWorkerPool.stats().busy, 0);
  for (const wake of waiters) {
    wake();
  }
  const results = yield* Effect.promise(() => Promise.all(tasks.map((t) => t.done)));
  assert.deepEqual(
    results.map((r) => (r.type === "complete" ? r.value : r)),
    Array.from({ length: 20 }, (_, i) => 100 + i),
  );
  assert.deepEqual(singleWorkerPool.stats(), {
    workers: 1,
    busy: 0,
    holding: 0,
    parked: 0,
    queued: 0,
  });
  yield* singleWorkerPool.shutdown;

  const pool = yield* makeQuickJSPool({
    warmWorkers: 1,
    parkDelayMs: 15,
    overflowDelayMs: 15,
    idleShrinkMs: 50,
  });

  // Hostile CPU and output loops overflow to dedicated workers without blocking
  // unrelated or previously parked scripts, then shrink back after cancellation.
  let wakeParked: (() => void) | undefined;
  const parked = submitPoolTask(pool, { code: "return await wait()" }, ["wait"], (req, r) => {
    wakeParked = () => r({ id: req.id, value: "resumed" });
  });
  yield* waitUntil(() => wakeParked !== undefined && pool.stats().parked === 1, "parked waiter");

  // Signal without awaiting a reply. Suspending at mark() would let the pool
  // park a loop and reuse its worker before the loop starts.
  const spinStarted = yield* Deferred.make<void>();
  const floodStarted = yield* Deferred.make<void>();
  const spinner = submitPoolTask(pool, { code: "mark(); while (true) {}" }, ["mark"], () =>
    Deferred.doneUnsafe(spinStarted, Effect.void),
  );
  const flood = submitPoolTask(
    pool,
    { code: 'mark(); for (;;) { try { text("x".repeat(65536)) } catch {} }' },
    ["mark"],
    () => Deferred.doneUnsafe(floodStarted, Effect.void),
  );
  yield* Deferred.await(spinStarted);
  yield* Deferred.await(floodStarted);
  assert.equal(pool.stats().busy, 2);

  const fresh = submitPoolTask(pool, { code: "return 42" });
  wakeParked!();
  const [freshDone, parkedDone] = yield* Effect.promise(() =>
    Promise.all([fresh.done, parked.done]),
  );
  assert.deepEqual(freshDone, { type: "complete", turnId: freshDone.turnId, value: 42 });
  assert.deepEqual(parkedDone, { type: "complete", turnId: parkedDone.turnId, value: "resumed" });
  assert.ok(pool.stats().workers >= 3);

  yield* Effect.promise(() => Promise.all([spinner.handle.cancel(), flood.handle.cancel()]));
  yield* waitUntil(() => pool.stats().workers === 1, "excess workers to shrink");
  assert.deepEqual(pool.stats(), { workers: 1, busy: 0, holding: 0, parked: 0, queued: 0 });

  // Tight synchronous host-call loops must not starve queued work.
  const chattering = submitPoolTask(
    pool,
    { code: "for (;;) await ping()" },
    ["ping"],
    (req, reply) => reply({ id: req.id, value: null }),
  );
  yield* Effect.sleep("30 millis");
  const queued = submitPoolTask(pool, { code: "return 42" });
  const queuedDone = yield* Effect.promise(() =>
    Promise.race([queued.done, delay(500).then(() => "timeout" as const)]),
  );
  assert.notEqual(queuedDone, "timeout");
  assert.equal(
    typeof queuedDone !== "string" && queuedDone.type === "complete" && queuedDone.value,
    42,
  );
  yield* Effect.promise(() => chattering.handle.cancel());

  // Replies can arrive before the consumer acknowledges suspension. Let
  // the VM park in between, then resume it once with the captured values.
  const suspended = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<ExecutionMessage>();
  const data = Uint8Array.of(17);
  const metadata = { key: "original" };
  const read = pool.prepare({ code: "const x = await read(); return [x.key, x.data[0]]" }, [
    "read",
  ]);
  const handle = read((message) => {
    if (message.type === "call") {
      handle.reply({ id: message.request.id, value: metadata, bytes: data });
      metadata.key = "changed";
      data[0] = 23;
    } else if (message.type === "suspended") {
      suspended.resolve();
    } else {
      complete.resolve(message);
    }
  });
  yield* Effect.promise(() => suspended.promise);
  yield* waitUntil(() => pool.stats().parked === 1, "park before acknowledgement");
  handle.onSuspended();
  const resumed = yield* Effect.promise(() => complete.promise);
  assert.equal(resumed.type, "complete");
  assert.deepEqual(resumed.value, ["original", 17]);
  assert.equal(data[0], 23);

  // Shutdown fails parked work cleanly and stops all workers.
  const waiting = submitPoolTask(pool, { code: "return await never()" }, ["never"]);
  yield* waitUntil(() => pool.stats().parked === 1, "shutdown waiter to park");
  yield* pool.shutdown;
  const closedMsg = yield* Effect.promise(() => waiting.done);
  assert.equal(closedMsg.type, "failure");
  assert.match(closedMsg.message, /closed/i);
  assert.equal(pool.stats().workers, 0);
});

// Node exposes worker creation and explicit garbage collection to this scenario.
const nodeScenario = Effect.gen(function* () {
  const pool = yield* makeQuickJSPool();
  process.once("worker", (worker: Worker) => {
    queueMicrotask(() => worker.emit("error", new Error("bootstrap failed")));
  });
  const failed = submitPoolTask(pool, { code: "return 1" });
  const result = yield* Effect.promise(() => failed.done);
  assert.equal(result.type, "failure");
  assert.match(result.message, /bootstrap failed/);
  const next = yield* Effect.promise(() => submitPoolTask(pool, { code: "return 2" }).done);
  assert.equal(next.type, "complete");
  assert.equal(next.value, 2);
  // A single overflow worker failing to boot must not kill queued tasks while
  // another live worker remains in the pool.
  const holdStarted = yield* Deferred.make<void>();
  const blocker = submitPoolTask(pool, { code: "mark(); for (;;) {}" }, ["mark"], () =>
    Deferred.doneUnsafe(holdStarted, Effect.void),
  );
  yield* Deferred.await(holdStarted);
  process.once("worker", (worker: Worker) => {
    queueMicrotask(() => worker.emit("error", new Error("overflow boot failed")));
  });
  const survivor = submitPoolTask(pool, { code: "return 99" });
  const survived = yield* Effect.promise(() => survivor.done);
  assert.equal(survived.type, "complete");
  assert.equal(survived.value, 99);
  yield* Effect.promise(() => blocker.handle.cancel());
  yield* pool.shutdown;

  const runtime = yield* testRuntime();
  const waiting = yield* Deferred.make<void>();
  let ref: WeakRef<{ n: number }> | undefined;
  function submit() {
    const input = { n: 42 };
    ref = new WeakRef(input);
    return runtime.evaluate(
      { code: "await gate(input.n)", input },
      {
        gate: () => Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never),
      },
    );
  }
  const id = yield* submit();
  yield* Deferred.await(waiting);
  assert.ok(global.gc);
  global.gc();
  assert.ok(ref);
  assert.equal(ref.deref(), undefined);
  yield* runtime.cancel(id);
});

await runScenario(
  Effect.gen(function* () {
    yield* poolScenario;
    if (!process.versions.bun) {
      yield* nodeScenario;
    }
  }),
);
