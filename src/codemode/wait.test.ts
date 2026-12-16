import { expect, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { makeSupervisor } from "../execution/supervisor.js";
import { json } from "../execution/result.js";
import { roundWait } from "./wait.js";

it.effect("sequential waits share one deadline and can still recover completed results", () =>
  Effect.gen(function* () {
    const ops = yield* makeSupervisor();
    const gate = yield* Deferred.make<number>();
    const id = yield* ops.start("slow", () => ({
      execution: { kind: "slow" },
      run: Effect.map(Deferred.await(gate), json),
    }));
    const wait = roundWait((id, waitMs) => ops.observe(id, { waitMs }), 100);
    const calls = yield* Effect.forkChild(
      Effect.gen(function* () {
        const elapsed: number[] = [];
        for (const ms of [40, 100, 100]) {
          const [duration, state] = yield* Effect.timed(wait(id, ms));
          expect(state.status).toBe("running");
          elapsed.push(Duration.toMillis(duration));
        }
        return elapsed;
      }),
      { startImmediately: true },
    );
    yield* TestClock.adjust(100);
    expect(yield* Fiber.join(calls)).toEqual([40, 60, 0]);
    yield* Deferred.succeed(gate, 7);
    yield* ops.result(id);
    expect(yield* wait(id)).toMatchObject({ status: "succeeded" });
  }),
);

it.effect("steering releases concurrent waits and future waits only for that round", () =>
  Effect.gen(function* () {
    const ops = yield* makeSupervisor();
    const gate = yield* Deferred.make<number>();
    const id = yield* ops.start("slow", () => ({
      execution: { kind: "slow" },
      run: Effect.map(Deferred.await(gate), json),
    }));
    const controller = new AbortController();
    const wait = roundWait((id, waitMs) => ops.observe(id, { waitMs }), 1000, controller.signal);
    const a = yield* Effect.forkChild(wait(id), { startImmediately: true });
    const b = yield* Effect.forkChild(wait(id), { startImmediately: true });
    yield* TestClock.adjust(1);
    controller.abort();
    for (const result of [yield* Fiber.join(a), yield* Fiber.join(b), yield* wait(id)]) {
      expect(result.status).toBe("running");
    }
    yield* Deferred.succeed(gate, 8);
    expect(yield* roundWait((id, waitMs) => ops.observe(id, { waitMs }), 100)(id)).toMatchObject({
      status: "succeeded",
    });
  }),
);
