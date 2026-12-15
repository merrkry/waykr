import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { makeOperations, SessionClosed, UnknownOperation } from "./runtime.js";

it.effect("retains a fast result and releases its resources before the session ends", () =>
  Effect.gen(function* () {
    const operations = yield* makeOperations<number>();
    const released = yield* Deferred.make<void>();
    const id = yield* operations.start(
      "count",
      Effect.acquireRelease(Effect.succeed(42), () => Deferred.succeed(released, undefined)),
    );

    const result = { status: "succeeded", value: 42 };
    expect(yield* operations.wait(id, 100)).toEqual(result);
    expect(yield* Deferred.isDone(released)).toBe(true);
    yield* operations.cancel(id);
    expect(yield* operations.wait(id, 0)).toEqual(result);
    expect(yield* operations.list()).toEqual([{ id, label: "count", status: "succeeded" }]);
  }),
);

it.effect("one wait expires while another receives the result of the same operation", () =>
  Effect.gen(function* () {
    const operations = yield* makeOperations<string>();
    const done = yield* Deferred.make<string>();
    const id = yield* operations.start("build", Deferred.await(done));
    const brief = yield* Effect.forkChild(Effect.timed(operations.wait(id, 50)));
    const patient = yield* Effect.forkChild(operations.wait(id, 500));

    yield* TestClock.adjust(50);
    const [elapsed, state] = yield* Fiber.join(brief);
    expect(Duration.toMillis(elapsed)).toBe(50);
    expect(state).toEqual({ status: "running" });
    expect(yield* operations.wait(id, 0)).toEqual({ status: "running" });
    yield* Deferred.succeed(done, "built");
    expect(yield* Fiber.join(patient)).toEqual({ status: "succeeded", value: "built" });
  }),
);

it.effect("a later round can recover work even if the first round loses its return value", () =>
  Effect.gen(function* () {
    const operations = yield* makeOperations<string>();
    const done = yield* Deferred.make<string>();
    const round = Effect.gen(function* () {
      yield* operations.start("report", Deferred.await(done));
      return yield* Effect.fail("script failed");
    });
    const script = yield* Effect.forkChild(Effect.scoped(round));
    expect(yield* Effect.flip(Fiber.join(script))).toBe("script failed");

    const [report] = yield* operations.list();
    if (!report) throw new Error("Missing report");
    expect(report).toMatchObject({ label: "report", status: "running" });
    yield* Deferred.succeed(done, "ready");
    expect(yield* operations.wait(report.id, 100)).toEqual({ status: "succeeded", value: "ready" });
  }),
);

it.effect("interrupting a round ends its waits and leaves the operation running", () =>
  Effect.gen(function* () {
    const operations = yield* makeOperations<number>();
    const done = yield* Deferred.make<number>();
    const id = yield* operations.start("test", Deferred.await(done));
    const waiter = yield* Effect.scoped(
      Effect.forkScoped(operations.wait(id, 1000), { startImmediately: true }),
    );

    expect(Exit.hasInterrupts(yield* Fiber.await(waiter))).toBe(true);
    expect(yield* operations.poll(id)).toEqual({ status: "running" });
    yield* Deferred.succeed(done, 7);
    expect(yield* operations.wait(id, 100)).toEqual({ status: "succeeded", value: 7 });
  }),
);

it.effect(
  "reports cancellation only after cleanup, without blocking the cancellation request",
  () =>
    Effect.gen(function* () {
      const operations = yield* makeOperations<never>();
      const started = yield* Deferred.make<void>();
      const cleanup = yield* Deferred.make<void>();
      const id = yield* operations.start(
        "watch",
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Deferred.await(cleanup));
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      );
      yield* Deferred.await(started);
      const waiter = yield* Effect.forkChild(operations.wait(id, 100), { startImmediately: true });
      yield* operations.cancel(id);
      const duringCleanup = yield* operations.poll(id);
      yield* Deferred.succeed(cleanup, undefined);
      expect(duringCleanup).toEqual({ status: "running" });
      expect(yield* Fiber.join(waiter)).toEqual({ status: "cancelled" });
      yield* operations.cancel(id);
      expect(yield* operations.poll(id)).toEqual({ status: "cancelled" });
    }),
);

it.effect("keeps typed failures and distinguishes defects from cancellation", () =>
  Effect.gen(function* () {
    const operations = yield* makeOperations<never, string>();
    const failed = yield* operations.start("test", Effect.fail("bad input"));
    const defect = yield* operations.start("test", Effect.die(new Error("broken")));
    expect(yield* operations.wait(failed, 100)).toEqual({ status: "failed", error: "bad input" });
    expect(yield* operations.wait(defect, 100)).toMatchObject({
      status: "failed",
      error: expect.any(Cause.UnknownError),
    });
    expect(yield* operations.poll(failed)).toEqual({ status: "failed", error: "bad input" });
  }),
);

it.effect("cancellation does not hide a cleanup failure", () =>
  Effect.gen(function* () {
    const operations = yield* makeOperations<never>();
    const started = yield* Deferred.make<void>();
    const id = yield* operations.start(
      "watch",
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.die(new Error("cleanup failed")));
        yield* Deferred.succeed(started, undefined);
        return yield* Effect.never;
      }),
    );
    yield* Deferred.await(started);
    yield* operations.cancel(id);
    expect(yield* operations.wait(id, 100)).toMatchObject({ status: "failed" });
  }),
);

it.effect("rejects unknown IDs and invalid wait budgets without disturbing live work", () =>
  Effect.gen(function* () {
    const operations = yield* makeOperations<never>();
    const id = yield* operations.start("watch", Effect.never);
    const missing = id + 1;
    expect(yield* Effect.flip(operations.wait(missing, 0))).toBeInstanceOf(UnknownOperation);
    expect(yield* Effect.flip(operations.cancel(missing))).toBeInstanceOf(UnknownOperation);
    for (const budget of [-1, Number.NaN, Infinity]) {
      expect(yield* Effect.flip(operations.wait(id, budget))).toBeInstanceOf(
        Cause.IllegalArgumentError,
      );
    }
    expect(yield* operations.poll(id)).toEqual({ status: "running" });
  }),
);

it.effect("closing a session releases live operations, drops results and rejects new work", () =>
  Effect.gen(function* () {
    const released = yield* Deferred.make<void>();
    const operations = yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* makeOperations<number>();
        const started = yield* Deferred.make<void>();
        yield* session.start(
          "watch",
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }),
        );
        yield* Deferred.await(started);
        const id = yield* session.start("count", Effect.succeed(1));
        yield* session.wait(id, 100);
        return session;
      }),
    );

    expect(yield* Deferred.isDone(released)).toBe(true);
    expect(yield* operations.list()).toEqual([]);
    const late = yield* Deferred.make<void>();
    const start = operations.start("late", Effect.as(Deferred.succeed(late, undefined), 2));
    expect(yield* Effect.flip(start)).toBeInstanceOf(SessionClosed);
    expect(yield* Deferred.isDone(late)).toBe(false);
  }),
);
