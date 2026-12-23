import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { bytes, json, InvalidResult, ResultTooLarge } from "./result.js";
import type { Payload } from "./result.js";
import {
  CapacityExceeded,
  ExecutionExpired,
  ExecutionRunning,
  makeSupervisor,
  ResultExpired,
  SupervisorClosed,
  UnknownExecution,
} from "./supervisor.js";
import type { ExecutionTrace } from "./diagnostics.js";
import type { Launch, Execution } from "./supervisor.js";

const task = (run: Launch<Execution>["run"]) => () => ({ execution: { kind: "task" }, run });

it.effect("a failed diagnostic sink cannot block completion or leak the last slot", () =>
  Effect.gen(function* () {
    let calls = 0;
    const s = yield* makeSupervisor({ maxQuickJS: 1 }, undefined, 0, undefined, () => {
      calls++;
      throw Error("sink closed");
    });
    for (const n of [1, 2]) {
      const id = yield* s.start("job", task(Effect.succeed(json(n))));
      expect(yield* s.result(id)).toEqual({ status: "succeeded", value: json(n) });
    }
    expect(calls).toBe(1);
  }),
);

it.effect("only a read from the completed wait records delivery", () =>
  Effect.gen(function* () {
    const events: Array<ExecutionTrace> = [];
    const s = yield* makeSupervisor({}, undefined, 0, undefined, (event) => events.push(event));
    const done = yield* Deferred.make<Payload>();
    const id = yield* s.start("private code", task(Deferred.await(done)));
    const timed = yield* Effect.forkChild(Effect.timeoutOption(s.storedResult(id, 2), 10));
    yield* TestClock.adjust(10);
    yield* Fiber.join(timed);
    const waiting = yield* Effect.forkChild(s.storedResult(id, 3), { startImmediately: true });
    yield* Deferred.succeed(done, bytes(Uint8Array.of(42, 43, 44)));
    const value = yield* Fiber.join(waiting);
    value.binary?.read(0, 2);
    value.binary?.read(2, 1);
    yield* s.result(id, 2);
    expect(events).toEqual([
      { type: "waiting", id, caller: 2 },
      { type: "waiting", id, caller: 3 },
      { type: "settled", id, kind: "task", status: "succeeded" },
      { type: "read", id, caller: 3, source: "result", bytes: 2, waited: true },
      { type: "read", id, caller: 3, source: "result", bytes: 1, waited: false },
      { type: "read", id, caller: 2, source: "result", bytes: 3, waited: false },
    ]);
  }),
);

it.effect("one observer times out while the dependency keeps waiting for the result", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor();
    const done = yield* Deferred.make<Payload>();
    const id = yield* s.start("build", task(Deferred.await(done)));
    const brief = yield* Effect.forkChild(Effect.timed(s.observe(id, { waitMs: 50 })));
    const patient = yield* Effect.forkChild(s.result(id));
    yield* TestClock.adjust(50);
    const [elapsed, state] = yield* Fiber.join(brief);
    expect(Duration.toMillis(elapsed)).toBe(50);
    expect(state.status).toBe("running");
    yield* Deferred.succeed(done, json("built"));
    expect(yield* Fiber.join(patient)).toEqual({ status: "succeeded", value: json("built") });
    expect(yield* s.result(id)).toEqual({ status: "succeeded", value: json("built") });
  }),
);

it.effect("discovers work after its launcher fails and an observation is interrupted", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor();
    const done = yield* Deferred.make<Payload>();
    const launch = Effect.gen(function* () {
      yield* s.start("report", task(Deferred.await(done)));
      return yield* Effect.fail("lost id");
    });
    const launcher = yield* Effect.forkChild(Effect.scoped(launch));
    expect(yield* Effect.flip(Fiber.join(launcher))).toBe("lost id");
    const [report] = yield* s.list();
    if (!report) {
      throw new Error("Missing execution");
    }
    expect(report).toMatchObject({ preview: "report", kind: "task", status: "running" });
    const waiter = yield* Effect.scoped(
      Effect.forkScoped(s.observe(report.id, { waitMs: 1000 }), { startImmediately: true }),
    );
    expect(Exit.hasInterrupts(yield* Fiber.await(waiter))).toBe(true);
    yield* Deferred.succeed(done, json("ready"));
    expect(yield* s.result(report.id)).toEqual({ status: "succeeded", value: json("ready") });
  }),
);

it.effect(
  "cancelling one dependent execution leaves the producer and a second dependent running",
  () =>
    Effect.gen(function* () {
      const s = yield* makeSupervisor();
      const done = yield* Deferred.make<Payload>();
      const id = yield* s.start("producer", task(Deferred.await(done)));
      const wait = s.result(id).pipe(
        Effect.orDie,
        Effect.map((result) => json(result.status)),
      );
      const first = yield* s.start("first", task(wait));
      const second = yield* s.start("second", task(wait));
      yield* Effect.yieldNow;
      yield* s.cancel(first);
      expect(yield* s.result(first)).toEqual({ status: "cancelled" });
      expect((yield* s.usage()).running).toBe(2);
      yield* Deferred.succeed(done, json(42));
      expect(yield* s.result(second)).toEqual({ status: "succeeded", value: json("succeeded") });
    }),
);

it.effect("keeps capacity reserved during cleanup and rejects release of live work", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor({ maxQuickJS: 1 });
    const started = yield* Deferred.make<void>();
    const cleanup = yield* Deferred.make<void>();
    const id = yield* s.start(
      "watch",
      task(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Deferred.await(cleanup));
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      ),
    );
    yield* Deferred.await(started);
    yield* s.cancel(id);
    expect((yield* s.observe(id)).status).toBe("running");
    expect(yield* Effect.flip(s.release(id))).toBeInstanceOf(ExecutionRunning);
    const next = s.start("build", task(Effect.succeed(json(1))));
    expect(yield* Effect.flip(next)).toBeInstanceOf(CapacityExceeded);
    yield* Deferred.succeed(cleanup, undefined);
    expect(yield* s.result(id)).toEqual({ status: "cancelled" });
    expect(yield* next).toBe(id + 1);
  }),
);

it.effect(
  "publishes typed failures repeatedly and distinguishes cleanup defects from cancellation",
  () =>
    Effect.gen(function* () {
      const s = yield* makeSupervisor();
      const failed = yield* s.start("invalid", task(Effect.fail(json({ reason: "bad input" }))));
      const expected = { status: "failed", error: json({ reason: "bad input" }) };
      expect(yield* s.result(failed)).toEqual(expected);
      expect(yield* s.result(failed)).toEqual(expected);
      const started = yield* Deferred.make<void>();
      const id = yield* s.start(
        "watch",
        task(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Effect.die(new Error("broken")));
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }),
        ),
      );
      yield* Deferred.await(started);
      yield* s.cancel(id);
      expect(yield* s.result(id)).toMatchObject({
        status: "failed",
        error: { value: { name: "Defect", message: expect.stringContaining("broken") } },
      });
    }),
);

it.effect("observes independent byte ranges, exposes gaps and retains the full result", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor({ historyBytes: 4 });
    const ready = yield* Deferred.make<void>();
    const more = yield* Deferred.make<void>();
    const id = yield* s.start("progress", (open) => {
      const output = open();
      return {
        execution: { kind: "progress", output },
        run: Effect.gen(function* () {
          output.append(Uint8Array.of(1, 2, 3, 4));
          yield* Deferred.succeed(ready, undefined);
          yield* Deferred.await(more);
          output.append(Uint8Array.of(5));
          return json([1, 2, 3, 4, 5]);
        }),
      };
    });
    yield* Deferred.await(ready);
    const first = yield* s.observe(id, { maxBytes: 1 });
    expect(first.output).toMatchObject({ data: Uint8Array.of(1), next: 1, eof: false });
    expect((yield* s.observe(id, { maxBytes: 2 })).output?.data).toEqual(Uint8Array.of(1, 2));
    yield* Deferred.succeed(more, undefined);
    expect(yield* s.result(id)).toEqual({ status: "succeeded", value: json([1, 2, 3, 4, 5]) });
    expect(yield* Effect.flip(s.observe(id, { offset: first.output!.next }))).toMatchObject({
      _tag: "OutputExpired",
      id,
      offset: 1,
      start: 4,
    });
    expect((yield* s.observe(id)).output).toMatchObject({
      data: Uint8Array.of(5),
      start: 4,
      next: 5,
      eof: true,
    });
    yield* s.release(id);
    expect(yield* s.usage()).toEqual({ running: 0, records: 0, historyBytes: 0, resultBytes: 0 });
    expect(yield* Effect.flip(s.result(id))).toBeInstanceOf(ExecutionExpired);
  }),
);

it.effect("isolates producer and reader mutations for both JSON and bytes", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor();
    const original = { values: [1] };
    const id = yield* s.start("json", task(Effect.succeed(json(original))));
    const first = yield* s.result(id);
    original.values.push(2);
    if (first.status !== "succeeded") {
      throw new Error("Missing result");
    }
    expect(first.value).toEqual(json({ values: [1] }));
    const reader = first.value.value;
    if (
      !reader ||
      typeof reader !== "object" ||
      !("values" in reader) ||
      !Array.isArray(reader.values)
    ) {
      throw new Error("Missing JSON array");
    }
    reader.values.push(3);
    expect(yield* s.result(id)).toEqual({ status: "succeeded", value: json({ values: [1] }) });
    const data = Buffer.from([1, 2]);
    const binary = yield* s.start("bytes", task(Effect.succeed(bytes(data))));
    const result = yield* s.result(binary);
    data[0] = 3;
    if (result.status !== "succeeded" || result.value.type !== "bytes") {
      throw new Error("Missing bytes");
    }
    expect(result.value.value[0]).toBe(1);
    result.value.value[1] = 4;
    expect(yield* s.result(binary)).toEqual({
      status: "succeeded",
      value: bytes(Uint8Array.of(1, 2)),
    });
  }),
);

it.effect("evicts by completion order with independent limits for results and records", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor({ maxRecords: 3, resultBytes: 2 });
    const done = yield* Deferred.make<Payload>();
    const slow = yield* s.start("slow", task(Deferred.await(done)));
    const start = () => s.start("fast", task(Effect.succeed(json(1))));
    const fast = yield* start();
    yield* s.result(fast);
    yield* Deferred.succeed(done, json(2));
    yield* s.result(slow);
    yield* s.result(fast);
    const last = yield* start();
    yield* s.result(last);
    expect(yield* Effect.flip(s.result(fast))).toBeInstanceOf(ResultExpired);
    expect(yield* s.observe(fast)).toMatchObject({ status: "succeeded", resultAvailable: false });
    expect(yield* s.result(slow)).toEqual({ status: "succeeded", value: json(2) });
    expect((yield* s.usage()).resultBytes).toBe(2);
    const next = yield* start();
    expect(yield* Effect.flip(s.observe(fast))).toBeInstanceOf(ExecutionExpired);
    expect(yield* Effect.flip(s.cancel(next + 1))).toBeInstanceOf(UnknownExecution);
    expect((yield* s.usage()).records).toBe(3);
  }),
);

it.effect("delivers results to registered waiters even under immediate eviction pressure", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor({ resultBytes: 1 });
    const gate = yield* Deferred.make<void>();
    const ids = yield* Effect.forEach([1, 2, 3], (n) =>
      s.start("producer", task(Effect.as(Deferred.await(gate), json(n)))),
    );
    const waiters = yield* Effect.forEach(ids, (id) =>
      Effect.forkChild(s.result(id), { startImmediately: true }),
    );
    yield* Deferred.succeed(gate, undefined);
    for (const [index, waiter] of waiters.entries()) {
      expect(yield* Fiber.join(waiter)).toEqual({ status: "succeeded", value: json(index + 1) });
    }
    expect((yield* s.usage()).resultBytes).toBe(1);
  }),
);

it.effect(
  "rejects oversize delivery without truncation, resubmission or changing completion status",
  () =>
    Effect.gen(function* () {
      const s = yield* makeSupervisor({ maxResultBytes: 4 });
      let calls = 0;
      const id = yield* s.start(
        "utf8",
        task(
          Effect.sync(() => {
            calls++;
            return json("中");
          }),
        ),
      );
      expect(yield* Effect.flip(s.result(id))).toBeInstanceOf(ResultTooLarge);
      expect(yield* Effect.flip(s.result(id))).toBeInstanceOf(ResultTooLarge);
      expect(yield* s.observe(id)).toMatchObject({ status: "succeeded", resultAvailable: false });
      expect(calls).toBe(1);
      expect((yield* s.usage()).resultBytes).toBe(0);
    }),
);

it.effect("rejects invalid budgets and unknown executions without disturbing live work", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor();
    const id = yield* s.start("watch", task(Effect.never));
    for (const waitMs of [-1, Number.NaN, Infinity]) {
      expect(yield* Effect.flip(s.observe(id, { waitMs }))).toBeInstanceOf(
        Cause.IllegalArgumentError,
      );
    }
    expect(yield* Effect.flip(s.result(id + 1))).toBeInstanceOf(UnknownExecution);
    expect(yield* Effect.flip(s.observe(0))).toBeInstanceOf(UnknownExecution);
    expect((yield* s.observe(id)).status).toBe("running");
  }),
);

it.effect("shuts down live work, releases records and rejects late submissions", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor();
    const released = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    yield* s.start(
      "watch",
      task(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      ),
    );
    yield* Deferred.await(started);
    yield* s.shutdown;
    expect(yield* Deferred.isDone(released)).toBe(true);
    expect(yield* s.list()).toEqual([]);
    expect(yield* Effect.flip(s.start("late", task(Effect.never)))).toBeInstanceOf(
      SupervisorClosed,
    );
  }),
);

it.effect("never evicts live work to admit concurrent submissions", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor({ maxRecords: 3, maxQuickJS: 4 });
    const old = yield* s.start("old", task(Effect.succeed(json(null))));
    yield* s.result(old);
    const attempts = yield* Effect.forEach(
      Array.from({ length: 64 }),
      () =>
        Effect.match(s.start("pending", task(Effect.never)), {
          onSuccess: (id) => id,
          onFailure: (error) => error._tag,
        }),
      { concurrency: "unbounded" },
    );
    expect(attempts.filter((x) => x === "CapacityExceeded")).toHaveLength(61);
    expect((yield* s.list()).map((r) => r.id)).toEqual([2, 3, 4]);
    expect(yield* s.usage()).toEqual({ records: 3, running: 3, resultBytes: 0, historyBytes: 0 });
  }),
);

it.effect("finishes cleanup before delivery and rejects invalid JSON without storing null", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor();
    const released = yield* Deferred.make<void>();
    const id = yield* s.start(
      "invalid",
      task(
        Effect.acquireRelease(Effect.succeed(json([Number.NaN])), () =>
          Deferred.succeed(released, undefined),
        ),
      ),
    );
    expect(yield* Effect.flip(s.result(id))).toBeInstanceOf(InvalidResult);
    expect(yield* Deferred.isDone(released)).toBe(true);
    yield* s.cancel(id);
    expect(yield* Effect.flip(s.result(id))).toBeInstanceOf(InvalidResult);
  }),
);

it.effect("indexes direct running children without tying their lifetime to the parent", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor();
    const start = (parentId: number) => s.start("child", task(Effect.never), { parentId });
    expect(yield* Effect.flip(start(1))).toBeInstanceOf(UnknownExecution);
    const root = yield* s.start("root", task(Effect.never), { label: "build" });
    const first = yield* start(root);
    const next = yield* start(root);
    const leaf = yield* start(first);
    expect(yield* s.status(root)).not.toHaveProperty("parentId");
    expect(s.references(root, 1)).toEqual({
      children: [{ id: first, kind: "task" }],
      moreChildren: true,
    });
    yield* s.cancel(first);
    yield* s.result(first);
    expect(s.references(root, 1)).toEqual({ children: [{ id: next, kind: "task" }] });
    expect(s.references(first, 1)).toEqual({ children: [{ id: leaf, kind: "task" }] });
    expect(String(yield* Effect.flip(start(first)))).toContain("already finished");
    yield* s.release(first);
    expect(s.references(first, 1)).toEqual({});
    expect(yield* s.status(leaf)).toMatchObject({ parentId: first, status: "running" });
    yield* s.cancel(root);
    yield* s.result(root);
    yield* s.release(root);
    const replacement = yield* s.start("new root", task(Effect.never), { label: "build" });
    expect(s.references(replacement, 4)).toEqual({});
    expect(yield* s.status(next)).toMatchObject({ parentId: root, status: "running" });
  }),
);

it.effect(
  "cancels a live subtree through released intermediates, even after the root finishes",
  () =>
    Effect.gen(function* () {
      const s = yield* makeSupervisor();
      const root = yield* s.start("root", task(Effect.never));
      const middle = yield* s.start("middle", task(Effect.never), { parentId: root });
      const leaf = yield* s.start("leaf", task(Effect.never), { parentId: middle });
      const unrelated = yield* s.start("unrelated", task(Effect.never));
      yield* s.cancel(middle);
      yield* s.result(middle);
      yield* s.release(middle);
      yield* s.cancel(root);
      yield* s.result(root);
      expect((yield* s.status(leaf)).status).toBe("running");
      expect(yield* s.cancel(root, { recursive: true })).toBe(true);
      expect(yield* s.result(leaf)).toEqual({ status: "cancelled" });
      expect((yield* s.status(unrelated)).status).toBe("running");
    }),
);

it.effect("cancels queued launches while an unrelated backend is saturated", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor({ maxQuickJS: 1, maxProcesses: 1, maxMcp: 1 });
    const root = yield* s.start("root", task(Effect.never));
    const proc = yield* s.start("busy", task(Effect.never), { lane: "maxProcesses" });
    const queued = yield* Effect.forkChild(
      s.start("queued", task(Effect.never), {
        parentId: root,
        lane: "maxProcesses",
        label: "queued",
      }),
      { startImmediately: true },
    );
    const call = yield* s.start("call", task(Effect.never), { lane: "maxMcp", parentId: root });
    expect(yield* s.cancel(root, { recursive: true })).toBe(true);
    expect(Exit.isFailure(yield* Fiber.await(queued))).toBe(true);
    expect(yield* s.result(call)).toEqual({ status: "cancelled" });
    expect((yield* s.status(proc)).status).toBe("running");
    yield* s.cancel(proc);
    yield* s.result(proc);
    const later = yield* s.start("other", task(Effect.never), {
      lane: "maxProcesses",
      label: "queued",
    });
    expect(later).toBe(call + 1);
  }),
);

it.effect("admits a burst of internal launches in order as a slot becomes available", () =>
  Effect.gen(function* () {
    const s = yield* makeSupervisor({ maxQuickJS: 4 });
    const parents = yield* Effect.forEach([1, 2, 3], () => s.start("parent", task(Effect.never)));
    const blocker = yield* s.start("busy", task(Effect.never));
    const burst = parents.flatMap((id) => Array<number>(64).fill(id));
    const requests = yield* Effect.forEach(burst, (parent) =>
      Effect.forkChild(s.start("child", task(Effect.succeed(json(null))), { parentId: parent }), {
        startImmediately: true,
      }),
    );
    yield* s.cancel(blocker);
    const ids = yield* Effect.forEach(requests, Fiber.join);
    expect(ids).toEqual(burst.map((_, i) => blocker + i + 1));
    yield* s.result(ids.at(-1)!);
    for (const id of parents) {
      expect(s.references(id, 1)).toEqual({});
    }
  }),
);

it.effect(
  "reports sustained contention once and admits queued children in order after cleanup",
  () =>
    Effect.gen(function* () {
      const events: Array<unknown> = [];
      const s = yield* makeSupervisor({ maxQuickJS: 3 }, (event) => events.push(event));
      const p = yield* s.start("p", task(Effect.never));
      const q = yield* s.start("q", task(Effect.never));
      const a = yield* s.start("a", task(Effect.never));
      const enqueue = (parent: number) =>
        Effect.forkChild(s.start("child", task(Effect.never), { parentId: parent }), {
          startImmediately: true,
        });
      const first = yield* enqueue(p);
      const second = yield* enqueue(q);
      yield* TestClock.adjust(999);
      expect(events).toEqual([]);
      yield* TestClock.adjust(5000);
      expect(events).toEqual([
        { type: "capacityPressure", resource: "maxQuickJS", limit: 3, waiting: [p, q] },
      ]);
      yield* s.cancel(a);
      const b = yield* Fiber.join(first);
      expect((yield* s.status(a)).status).toBe("cancelled");
      expect(yield* s.status(b)).toMatchObject({ status: "running", parentId: p });
      yield* s.cancel(b);
      const c = yield* Fiber.join(second);
      expect(yield* s.status(c)).toMatchObject({ status: "running", parentId: q });
      const abandoned = yield* enqueue(p);
      yield* Fiber.interrupt(abandoned);
      yield* TestClock.adjust(2000);
      expect(events).toHaveLength(1);
      yield* s.cancel(c);
      yield* s.result(c);
      expect(yield* s.start("new", task(Effect.never))).toBe(c + 1);
    }),
);

it.effect(
  "holds names across completion, frees them on release or eviction and never rebinds an ID",
  () =>
    Effect.gen(function* () {
      const s = yield* makeSupervisor({ maxRecords: 1 });
      const run = task(Effect.succeed(json(null)));
      const start = () => s.start("python3", run, { label: "build" });
      const first = yield* start();
      yield* s.result(first);
      expect(yield* s.lookupLabel("build")).toBe(first);
      expect(yield* s.status(first)).toMatchObject({ label: "build", preview: "python3" });
      expect(String(yield* Effect.flip(start()))).toContain(`execution ${first}`);
      yield* s.release(first);
      const second = yield* start();
      expect(second).not.toBe(first);
      yield* s.result(second);
      const third = yield* s.start("python3", run);
      yield* s.result(third);
      expect(String(yield* Effect.flip(s.lookupLabel("build")))).toContain(
        "Unknown execution label",
      );
      const fourth = yield* start();
      expect(yield* s.lookupLabel("build")).toBe(fourth);
      expect(yield* Effect.flip(s.cancel(second))).toBeInstanceOf(ExecutionExpired);
    }),
);

it.effect(
  "claims a label before waiting for a slot and releases it on rejection or interruption",
  () =>
    Effect.gen(function* () {
      const s = yield* makeSupervisor({ maxQuickJS: 1 });
      const parent = yield* s.start("parent", task(Effect.never));
      let prepared = 0;
      const run = () => {
        prepared++;
        return task(Effect.succeed(json(null)))();
      };
      const named = () => s.start("build", run, { label: "build" });
      const queued = yield* Effect.forkChild(
        s.start("child", run, { parentId: parent, label: "build" }),
        { startImmediately: true },
      );
      expect(String(yield* Effect.flip(s.lookupLabel("build")))).toContain("still queued");
      expect(s.references(parent, 4)).toEqual({});
      expect(String(yield* Effect.flip(named()))).toContain("already in use");
      yield* Fiber.interrupt(queued);
      expect(yield* Effect.flip(named())).toBeInstanceOf(CapacityExceeded);
      expect(prepared).toBe(0);
      yield* s.cancel(parent);
      yield* s.result(parent);
      const ids = yield* Effect.all([Effect.option(named()), Effect.option(named())], {
        concurrency: "unbounded",
      });
      expect(ids.filter((id) => id._tag === "Some")).toHaveLength(1);
      expect(prepared).toBe(1);
      expect(yield* s.lookupLabel("build")).toBe(parent + 1);
    }),
);
