import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Stream } from "effect";
import { makeHistory } from "./history.js";

it.effect("replays data immediately, then wakes independent readers on append and EOF", () =>
  Effect.gen(function* () {
    const log = makeHistory()();
    log.append(Uint8Array.of(1, 2));
    const snapshot = log.stream(log.info().bytes);
    const follow = Stream.runCollect(log.stream());
    const first = yield* Effect.forkChild(follow, { startImmediately: true });
    const second = yield* Effect.forkChild(follow, { startImmediately: true });
    log.append(Uint8Array.of(3));
    expect(yield* Stream.runCollect(snapshot)).toEqual([Uint8Array.of(1, 2)]);
    log.end();
    for (const fiber of [first, second]) {
      expect((yield* Fiber.join(fiber)).flatMap((data) => [...data])).toEqual([1, 2, 3]);
    }
    expect(yield* follow).toEqual([Uint8Array.of(1, 2, 3)]);
  }),
);

it.effect("evicts old pages locally and across the session without hiding gaps", () =>
  Effect.gen(function* () {
    const open = makeHistory(8);
    const a = open(4);
    const b = open(4);
    a.append(Uint8Array.of(1, 2, 3, 4, 5));
    expect(a.info()).toEqual({ start: 4, bytes: 5, eof: false });
    expect(a.read(4, 10)).toEqual(Uint8Array.of(5));
    expect(String(yield* Effect.flip(Stream.runDrain(a.stream())))).toMatch(/expired/);
    b.append(Uint8Array.of(6));
    const c = open(4);
    c.append(Uint8Array.of(7));
    expect(a.info().start).toBe(5);
    expect(() => a.read(4, 1)).toThrow(/expired/);
    expect(b.read(0, 1)).toEqual(Uint8Array.of(6));
  }),
);

it("reads exact byte ranges across pages without retaining the producer's buffers", () => {
  const log = makeHistory()();
  const data = new Uint8Array(50000).map((_, i) => i % 251);
  log.append(data);
  const expected = data.slice(16380, 49000);
  data.fill(0);
  expect(log.read(16380, expected.length)).toEqual(expected);
});
