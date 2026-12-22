import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Stream } from "effect";
import { fixedOutput, makeHistory } from "./history.js";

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
  const data = new Uint8Array(50_000).map((_, i) => i % 251);
  log.append(data);
  const expected = data.slice(16_380, 49_000);
  data.fill(0);
  expect(log.read(16_380, expected.length)).toEqual(expected);
});

it("never splits an output reference across observations or evicts part of it", () => {
  const open = makeHistory(32_768);
  const log = open();
  const marker = { type: "image", source: { type: "file", path: "图片.png" } };
  const n = new TextEncoder().encode(JSON.stringify(marker)).length;
  const before = new Uint8Array(16_380).fill(42);
  log.append(before);
  log.appendRecord(marker);
  log.append(Uint8Array.of(9));
  expect(log.readPage(16_379, 200)).toEqual({ data: Uint8Array.of(42), next: 16_380 });
  expect(log.readPage(16_380, 0).next).toBe(16_380);
  expect(() => log.readPage(16_380, n - 1)).toThrow(/maxBytes/);
  expect(() => log.readPage(16_381, n)).toThrow(/inside/);
  const ref = log.readPage(16_380, n);
  expect(ref.reference).toEqual(marker);
  expect(ref.next).toBe(16_380 + n);
  expect(log.readPage(ref.next, 10).data).toEqual(Uint8Array.of(9));
  const other = open();
  other.append(new Uint8Array(16_384));
  expect(log.info().start).toBe(16_380);
  expect(log.readPage(16_380, n)).toEqual(ref);
  other.append(Uint8Array.of(1));
  expect(() => log.readPage(16_380, n)).toThrow(/expired/);
  expect(open.allocatedBytes()).toBe(32_768);
});

it("rejects oversized references without changing the existing history", () => {
  const log = makeHistory(16)();
  log.append(Uint8Array.of(1));
  expect(() => log.appendRecord({ path: "x".repeat(16) })).toThrow(/exceeds/);
  expect(log.readPage(0, 100)).toEqual({ data: Uint8Array.of(1), next: 1 });
});

it("reads trailing raw bytes without including atomic records or rescanning older pages", () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const log = makeHistory(8 * 1024 * 1024)();
  expect(log.readTail(64)).toEqual(new Uint8Array());
  expect(log.readTail(0)).toEqual(new Uint8Array());

  log.append(enc.encode("a".repeat(2 * 1024 * 1024)));
  log.append(enc.encode("before-"));
  log.appendRecord({ type: "image", mimeType: "image/png" });
  log.append(enc.encode("middle-"));
  log.appendRecord({ type: "image", mimeType: "image/png" });
  log.append(enc.encode("tail"));
  log.appendRecord({ type: "image", mimeType: "image/png" });

  expect(dec.decode(log.readTail(18))).toBe("before-middle-tail");
  expect(dec.decode(log.readTail(11))).toBe("middle-tail");
  expect(dec.decode(log.readTail(4))).toBe("tail");

  const fixed = fixedOutput([
    "alpha-",
    { type: "image", mimeType: "image/png" },
    "omega",
    { type: "image", mimeType: "image/png" },
  ]);
  expect(dec.decode(fixed.readTail(64))).toBe("alpha-omega");
  expect(dec.decode(fixed.readTail(5))).toBe("omega");

  const recordsOnly = fixedOutput([{ type: "image", mimeType: "image/png" }]);
  expect(recordsOnly.readTail(64)).toEqual(new Uint8Array());
});
