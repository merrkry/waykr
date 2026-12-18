import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Deferred, Effect } from "effect";
import { json } from "../../src/execution/result.js";
import { WithBytes } from "../../src/quickjs/backend.js";
import { makeQuickJSPool } from "../../src/quickjs/pool.js";
import type { ExecutionMessage, QuickJSPool } from "../../src/quickjs/pool.js";
import type { Program, Reply } from "../../src/quickjs/vm.js";
import { makeRuntime } from "../../src/runtime.js";
import { platform } from "../../src/platform.js";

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
  const handle = pool.submit(program, names, (message) => {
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
  // 1. Park 20 suspended scripts onto one warm worker and verify all resume cleanly.
  //    Use a high overflowDelayMs here so ordinary host scheduling jitter cannot mask
  //    single-worker multiplexing; overflow and shrinking are tested separately below.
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

  // 2. Hostile CPU and output loops overflow to dedicated workers without blocking
  //    unrelated or previously parked scripts, then shrink back after cancellation.
  let wakeParked: (() => void) | undefined;
  const parked = submitPoolTask(pool, { code: "return await wait()" }, ["wait"], (req, r) => {
    wakeParked = () => r({ id: req.id, value: "resumed" });
  });
  yield* waitUntil(() => wakeParked !== undefined && pool.stats().parked === 1, "parked waiter");

  const spinStarted = yield* Deferred.make<void>();
  const floodStarted = yield* Deferred.make<void>();
  const spinner = submitPoolTask(
    pool,
    { code: "await mark(); while (true) {}" },
    ["mark"],
    (req, reply) => {
      Deferred.doneUnsafe(spinStarted, Effect.void);
      reply({ id: req.id, value: null });
    },
  );
  const flood = submitPoolTask(
    pool,
    { code: 'await mark(); for (;;) { try { text("x".repeat(65536)) } catch {} }' },
    ["mark"],
    (req, reply) => {
      Deferred.doneUnsafe(floodStarted, Effect.void);
      reply({ id: req.id, value: null });
    },
  );
  yield* Deferred.await(spinStarted);
  yield* Deferred.await(floodStarted);
  // Ensure both hostile loops are actively occupying two workers before testing responsiveness.
  yield* waitUntil(() => pool.stats().busy === 2, "both hostile loops running");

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

  // 3. Tight synchronous host-call loops must not starve queued work.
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

  // 4. Shutdown fails parked work cleanly and stops all workers.
  const waiting = submitPoolTask(pool, { code: "return await never()" }, ["never"]);
  yield* waitUntil(() => pool.stats().parked === 1, "shutdown waiter to park");
  yield* pool.shutdown;
  const closedMsg = yield* Effect.promise(() => waiting.done);
  assert.equal(closedMsg.type, "failure");
  assert.match(closedMsg.message, /closed/i);
  assert.equal(pool.stats().workers, 0);
});

const scenario = Effect.gen(function* () {
  const runtime = yield* makeRuntime({ limits: { maxRunning: 2 } });
  const error = yield* runtime.evaluate(
    { code: 'try { await fail() } catch (e) { throw TypeError("guest: " + e.message) }' },
    {
      fail: () => Effect.fail(new Error("host failure")),
    },
  );
  assert.deepEqual(yield* runtime.result(error), {
    status: "failed",
    error: json({ name: "TypeError", message: "guest: host failure" }),
  });

  const started = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  const blocked = yield* runtime.evaluate(
    { code: "await block()" },
    {
      block: () =>
        Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
          Effect.ensuring(Deferred.succeed(released, undefined)),
        ),
    },
  );
  yield* Deferred.await(started);
  yield* runtime.cancel(blocked);
  assert.deepEqual(yield* runtime.result(blocked), { status: "cancelled" });
  assert.ok(yield* Deferred.isDone(released));

  const busy = Effect.fnUntraced(function* (loop: string) {
    const ready = yield* Deferred.make<void>();
    const id = yield* runtime.evaluate(
      { code: 'text("busy"); ready(); ' + loop },
      {
        ready: () => Deferred.succeed(ready, undefined),
      },
    );
    yield* Deferred.await(ready);
    const first = yield* runtime.observe(id, { maxBytes: 4 });
    assert.equal(new TextDecoder().decode(first.output?.data), "busy");
    return id;
  });
  for (const loop of ["while(true){}", "while(true) await null"]) {
    const id = yield* busy(loop);
    assert.equal((yield* runtime.observe(id, { waitMs: 5 })).status, "running");
    const other = yield* runtime.evaluate({ code: "return 42" });
    assert.deepEqual(yield* runtime.result(other), { status: "succeeded", value: json(42) });
    yield* runtime.cancel(id);
    assert.deepEqual(yield* runtime.result(id), { status: "cancelled" });
  }
  const bytes = 2 * 1024 * 1024 - 1;
  const large = yield* runtime.evaluate({
    code: 'text("x".repeat(input) + "😀"); return input',
    input: bytes,
  });
  assert.deepEqual(yield* runtime.result(large), { status: "succeeded", value: json(bytes) });
  const last = yield* runtime.observe(large, { offset: bytes - 1 });
  assert.equal(last.output?.eof, true);
  assert.equal(new TextDecoder().decode(last.output?.data), "x😀");

  // OOM and global mutations must not leak to subsequent executions reusing a warm worker.
  const oom = yield* runtime.evaluate({
    code: "globalThis.leaked = 1; return new ArrayBuffer(8 * 1024 * 1024).byteLength",
    memoryLimit: 2 * 1024 * 1024,
  });
  assert.equal((yield* runtime.result(oom)).status, "failed");
  const clean = yield* runtime.evaluate({ code: "return typeof leaked" });
  assert.deepEqual(yield* runtime.result(clean), { status: "succeeded", value: json("undefined") });

  // Many suspended scripts parked behind a shared dependency remain unaffected by a CPU loop.
  const many = yield* makeRuntime({ limits: { maxRunning: 32 } });
  const sharedGate = yield* Deferred.make<number>();
  const producer = yield* many.evaluate(
    { code: "return await waitShared()" },
    { waitShared: () => Deferred.await(sharedGate) },
  );
  const waiters = yield* Effect.forEach(
    Array.from({ length: 16 }, (_, i) => i),
    (i) =>
      many.evaluate({
        input: { producer, i },
        code: "return (await execution(input.producer).result()) + input.i",
      }),
  );
  const hostile = yield* many.evaluate({
    code: 'for (;;) { try { text("x".repeat(65536)) } catch {} }',
  });
  yield* Effect.sleep("80 millis");
  yield* Deferred.succeed(sharedGate, 100);
  for (const [i, id] of waiters.entries()) {
    assert.deepEqual(yield* many.result(id), { status: "succeeded", value: json(100 + i) });
  }
  yield* many.cancel(hostile);
  assert.deepEqual(yield* many.result(hostile), { status: "cancelled" });
  yield* many.shutdown;

  // Queued replies snapshot mutable host byte buffers at handoff.
  const shared = new Uint8Array(1);
  const isolated = yield* runtime.evaluate(
    {
      code: "const a = readShared(1); const b = readShared(2); for (let i = 0; i < 200000; i++); return [(await a).data[0], (await b).data[0]]",
    },
    {
      readShared: ([n]) =>
        Effect.sync(() => {
          shared[0] = Number(n);
          return new WithBytes({}, shared);
        }),
    },
  );
  assert.deepEqual(yield* runtime.result(isolated), { status: "succeeded", value: json([1, 2]) });

  // Worker message deserialization errors (e.g. deeply nested results) fail cleanly
  // instead of stranding the worker or execution.
  const deep = yield* runtime.evaluate({
    code: "let a = 1; for (let i = 0; i < 4000; i++) a = [a]; return a",
  });
  const deepOutcome = yield* runtime.result(deep);
  assert.ok(deepOutcome.status === "failed" || deepOutcome.status === "succeeded");
  assert.deepEqual(yield* runtime.result(yield* runtime.evaluate({ code: "return 9" })), {
    status: "succeeded",
    value: json(9),
  });

  // Non-cloneable host replies fail the execution cleanly and leave workers reusable.
  for (const broken of [
    new Proxy({ x: 1 }, {}),
    {
      get x(): number {
        throw new Error("broken getter");
      },
    },
  ]) {
    const failed = yield* runtime.evaluate(
      { code: "return await lookup()" },
      { lookup: () => Effect.succeed(broken) },
    );
    assert.equal((yield* runtime.result(failed)).status, "failed");
  }
  assert.deepEqual(yield* runtime.result(yield* runtime.evaluate({ code: "return 7" })), {
    status: "succeeded",
    value: json(7),
  });

  // Program input is captured at submission even when dispatch waits for worker startup.
  const mutableInput = { x: 1 };
  const freshRuntime = yield* makeRuntime();
  const captured = yield* freshRuntime.evaluate({ code: "return input.x", input: mutableInput });
  mutableInput.x = 2;
  assert.deepEqual(yield* freshRuntime.result(captured), { status: "succeeded", value: json(1) });
  const badInput = yield* freshRuntime.evaluate({
    code: "return input",
    input: new Proxy({ x: 1 }, {}),
  });
  assert.equal((yield* freshRuntime.result(badInput)).status, "failed");
  yield* freshRuntime.shutdown;

  // Management work runs promptly even when all normal slots are actively occupied
  // by CPU loops, and normal work does not serialize behind a burst of CPU loops.
  const saturated = yield* makeRuntime({ limits: { maxRunning: 8, managementTimeoutMs: 250 } });
  yield* saturated.result(yield* saturated.evaluate({ code: "return 1" }));
  let startedLoops = 0;
  const allLoopsStarted = yield* Deferred.make<void>();
  for (let i = 0; i < 8; i++) {
    yield* saturated.evaluate(
      { code: "mark(); while (true) {}" },
      {
        mark: () =>
          Effect.sync(() => {
            if (++startedLoops === 8) {
              Deferred.doneUnsafe(allLoopsStarted, Effect.void);
            }
            return null;
          }),
      },
    );
  }
  yield* Deferred.await(allLoopsStarted);
  const managed = yield* saturated.manage("return 42");
  assert.deepEqual(yield* saturated.result(managed), { status: "succeeded", value: json(42) });
  yield* saturated.shutdown;

  const burst = yield* makeRuntime({ limits: { maxRunning: 16 } });
  yield* burst.result(yield* burst.evaluate({ code: "return 1" }));
  let burstStarted = 0;
  const allBurstStarted = yield* Deferred.make<void>();
  const burstLoops: Array<number> = [];
  for (let i = 0; i < 8; i++) {
    burstLoops.push(
      yield* burst.evaluate(
        { code: "mark(); while (true) {}" },
        {
          mark: () =>
            Effect.sync(() => {
              if (++burstStarted === 8) {
                Deferred.doneUnsafe(allBurstStarted, Effect.void);
              }
              return null;
            }),
        },
      ),
    );
  }
  const behindBurst = yield* burst.evaluate({ code: "return 42" });
  assert.deepEqual(yield* burst.result(behindBurst), { status: "succeeded", value: json(42) });
  yield* Deferred.await(allBurstStarted);
  for (const id of burstLoops) {
    yield* burst.cancel(id);
    assert.deepEqual(yield* burst.result(id), { status: "cancelled" });
  }
  yield* burst.shutdown;

  const heavyHold = yield* makeRuntime({ limits: { managementTimeoutMs: 120 } });
  const held = yield* Deferred.make<void>();
  const bigVm = yield* heavyHold.evaluate(
    {
      code: "const a = []; for (let i = 0; i < 600000; i++) a.push({ x: i }); await gate(); return a.length",
    },
    { gate: () => Effect.andThen(Deferred.succeed(held, undefined), Effect.never) },
  );
  yield* Deferred.await(held);
  yield* Effect.sleep("5 millis");
  const fastManage = yield* heavyHold.manage("return 42");
  const fastNormal = yield* heavyHold.evaluate({ code: "return 43" });
  assert.deepEqual(yield* heavyHold.result(fastManage), { status: "succeeded", value: json(42) });
  assert.deepEqual(yield* heavyHold.result(fastNormal), { status: "succeeded", value: json(43) });
  yield* heavyHold.cancel(bigVm);
  yield* heavyHold.shutdown;

  // Forced cancellation waits for the terminated worker thread to exit before settling.
  if (!process.versions.bun) {
    const events: Array<string> = [];
    const onWorker = (w: { once(event: "exit", fn: () => void): void }) => {
      w.once("exit", () => events.push("exit"));
    };
    process.on("worker", onWorker);
    try {
      const forced = yield* makeRuntime();
      const pinged = yield* Deferred.make<void>();
      const heavy = yield* forced.evaluate(
        {
          code: "const data = new Uint32Array(12000000); for (let i = 0; i < data.length; i++) data[i] = i * 104729; ping(); data.sort(); return data[0]",
        },
        { ping: () => Effect.as(Deferred.succeed(pinged, undefined), null) },
      );
      yield* Deferred.await(pinged);
      yield* Effect.sleep("2 millis");
      yield* forced.cancel(heavy);
      assert.deepEqual(yield* forced.result(heavy), { status: "cancelled" });
      events.push("cancelled");
      yield* forced.shutdown;
      assert.equal(events[0], "exit");
    } finally {
      process.off("worker", onWorker);
    }

    // Cancelling while a worker is already terminating from messageerror still waits for exit.
    const raceEvents: Array<string> = [];
    const raceRuntime = yield* makeRuntime();
    let raceId = 0;
    const onRaceWorker = (w: { once(event: "exit" | "messageerror", fn: () => void): void }) => {
      w.once("exit", () => raceEvents.push("exit"));
      w.once("messageerror", () => {
        raceEvents.push("messageerror");
        Effect.runFork(raceRuntime.cancel(raceId));
      });
    };
    process.on("worker", onRaceWorker);
    try {
      raceId = yield* raceRuntime.evaluate({
        code: "let a = 1; for (let i = 0; i < 4000; i++) a = [a]; return a",
      });
      const raceOutcome = yield* raceRuntime.result(raceId);
      raceEvents.push(raceOutcome.status);
      yield* raceRuntime.shutdown;
      assert.equal(raceEvents[0], "messageerror");
      assert.equal(raceEvents[1], "exit");
    } finally {
      process.off("worker", onRaceWorker);
    }
  }

  const closing = yield* Deferred.make<void>();
  const cleaned = yield* Deferred.make<void>();
  yield* runtime.evaluate(
    { code: "await stop()" },
    {
      stop: () =>
        Effect.andThen(Deferred.succeed(closing, undefined), Effect.never).pipe(
          Effect.ensuring(Deferred.succeed(cleaned, undefined)),
        ),
    },
  );
  yield* Deferred.await(closing);
  yield* busy('while(true) text("x".repeat(65536))');
  yield* runtime.shutdown;
  assert.ok(yield* Deferred.isDone(cleaned));
  assert.deepEqual(yield* runtime.usage(), {
    running: 0,
    records: 0,
    historyBytes: 0,
    resultBytes: 0,
  });
});

await Effect.runPromise(
  Effect.scoped(Effect.andThen(poolScenario, scenario).pipe(Effect.provide(platform))),
);
console.log(process.versions.bun ? "bun" : "node");
