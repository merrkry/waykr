import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { History } from "./history.js";
import { json } from "./result.js";
import { makeSupervisor, OutputExpired } from "./supervisor.js";

const start = Effect.fnUntraced(function* (historyBytes?: number) {
  const session = yield* makeSupervisor(historyBytes ? { historyBytes } : {});
  const finish = yield* Deferred.make<void>();
  let log!: History;
  const id = yield* session.start("server", (open) => {
    log = open();
    return {
      execution: { kind: "server", output: log },
      run: Effect.as(Deferred.await(finish), json(7)),
    };
  });
  return { session, id, log, finish: Deferred.succeed(finish, undefined) };
});

it.effect("shares one deadline across partial writes without consuming half a character", () =>
  Effect.gen(function* () {
    const { session, id, log } = yield* start();
    const waiting = yield* Effect.forkChild(session.next(id, { waitMs: 100 }), {
      startImmediately: true,
    });
    yield* TestClock.adjust(80);
    const bytes = new TextEncoder().encode("中");
    log.append(bytes.slice(0, 1));
    yield* TestClock.adjust(19);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect(yield* Fiber.join(waiting)).toMatchObject({ status: "running", chunk: "", eof: false });
    const second = yield* Effect.forkChild(session.next(id), { startImmediately: true });
    log.append(bytes.slice(1));
    expect(yield* Fiber.join(second)).toMatchObject({ status: "running", chunk: "中", eof: false });
  }),
);

it.effect("distributes updates once per consumer and keeps observation independent", () =>
  Effect.gen(function* () {
    const { session, id, log, finish } = yield* start();
    const harness = session.makeConsumer();
    const a = yield* Effect.forkChild(session.next(id), { startImmediately: true });
    const b = yield* Effect.forkChild(session.next(id), { startImmediately: true });
    log.append(Uint8Array.of(65));
    yield* TestClock.adjust(1);
    log.append(Uint8Array.of(66));
    expect([(yield* Fiber.join(a)).chunk, (yield* Fiber.join(b)).chunk].sort()).toEqual(["A", "B"]);
    expect((yield* session.observe(id)).output?.data).toEqual(Uint8Array.of(65, 66));
    expect((yield* harness.next(id)).chunk).toBe("AB");
    const final = yield* Effect.forkChild(session.next(id), { startImmediately: true });
    yield* finish;
    expect(yield* Fiber.join(final)).toMatchObject({ status: "succeeded", chunk: "", eof: true });
    expect(yield* session.result(id)).toEqual({ status: "succeeded", value: json(7) });
  }),
);

it.effect("reports each gap once and drains retained output even after completion", () =>
  Effect.gen(function* () {
    const { session, id, log, finish } = yield* start(4);
    log.append(new TextEncoder().encode("1234abcd"));
    yield* finish;
    yield* session.result(id);
    expect(yield* session.next(id, { maxBytes: 2 })).toMatchObject({
      status: "succeeded",
      chunk: "ab",
      omittedBytes: 4,
      eof: false,
    });
    expect(yield* session.next(id)).toMatchObject({ chunk: "cd", omittedBytes: 0, eof: true });
    expect(yield* session.next(id)).toMatchObject({ chunk: "", omittedBytes: 0, eof: true });
    expect(yield* Effect.flip(session.observe(id, { offset: 0 }))).toBeInstanceOf(OutputExpired);
  }),
);

it.effect("leaves the cursor intact when a text character or reference cannot fit", () =>
  Effect.gen(function* () {
    const { session, id, log, finish } = yield* start();
    log.append(new TextEncoder().encode("a中"));
    const reference = { type: "image", source: { type: "file", path: "a.png" } };
    log.appendRecord(reference);
    log.append(Uint8Array.of(98));
    yield* finish;
    yield* session.result(id);
    expect((yield* session.next(id, { maxBytes: 2 })).chunk).toBe("a");
    expect(String(yield* Effect.flip(session.next(id, { maxBytes: 2 })))).toMatch(/UTF-8/);
    expect((yield* session.next(id)).chunk).toBe("中");
    expect(String(yield* Effect.flip(session.next(id, { maxBytes: 2 })))).toMatch(/maxBytes/);
    expect(yield* session.next(id)).toMatchObject({ reference, eof: false });
    expect(yield* session.next(id)).toMatchObject({ chunk: "b", eof: true });
  }),
);

it.effect("wakes on cancellation even without an output channel", () =>
  Effect.gen(function* () {
    const session = yield* makeSupervisor();
    const id = yield* session.start("silent", () => ({
      execution: { kind: "silent" },
      run: Effect.never,
    }));
    expect(yield* session.next(id, { waitMs: 0 })).toMatchObject({
      status: "running",
      chunk: "",
      eof: false,
    });
    const waiting = yield* Effect.forkChild(session.next(id), { startImmediately: true });
    yield* session.cancel(id);
    expect(yield* Fiber.join(waiting)).toMatchObject({ status: "cancelled", chunk: "", eof: true });
  }),
);
