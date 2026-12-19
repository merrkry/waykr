import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { readContent } from "./consumer.js";
import { makeHistory } from "./history.js";
import type { History } from "./history.js";
import { json } from "./result.js";
import { makeSupervisor, OutputExpired } from "./supervisor.js";

const start = Effect.fnUntraced(function* (historyBytes?: number) {
  const runtime = yield* makeSupervisor(historyBytes ? { historyBytes } : {});
  const finish = yield* Deferred.make<void>();
  let log!: History;
  const id = yield* runtime.start("server", (open) => {
    log = open();
    return {
      execution: { kind: "server", output: log },
      run: Effect.as(Deferred.await(finish), json(7)),
    };
  });
  return { runtime, id, log, finish: Deferred.succeed(finish, undefined) };
});

it.effect("shares one deadline across partial writes without consuming half a character", () =>
  Effect.gen(function* () {
    const { runtime, id, log } = yield* start();
    const waiting = yield* Effect.forkChild(runtime.content(id, 0, { waitMs: 100 }), {
      startImmediately: true,
    });
    yield* TestClock.adjust(80);
    const bytes = new TextEncoder().encode("中");
    log.append(bytes.slice(0, 1));
    yield* TestClock.adjust(19);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect(yield* Fiber.join(waiting)).toMatchObject({ parts: [], next: 0, eof: false });
    const second = yield* Effect.forkChild(runtime.content(id, 0), { startImmediately: true });
    log.append(bytes.slice(1));
    expect(yield* Fiber.join(second)).toMatchObject({
      parts: [{ type: "text", text: "中" }],
      next: 3,
      eof: false,
    });
  }),
);

it.effect("allows independent reads at the same position and wakes at EOF", () =>
  Effect.gen(function* () {
    const { runtime, id, log, finish } = yield* start();
    const a = yield* Effect.forkChild(runtime.content(id, 0), { startImmediately: true });
    const b = yield* Effect.forkChild(runtime.content(id, 0), { startImmediately: true });
    log.append(Uint8Array.of(65));
    const first = yield* Fiber.join(a);
    expect(first.parts).toEqual([{ type: "text", text: "A" }]);
    expect(yield* Fiber.join(b)).toEqual(first);
    const final = yield* Effect.forkChild(runtime.content(id, first.next), {
      startImmediately: true,
    });
    yield* finish;
    expect(yield* Fiber.join(final)).toMatchObject({ parts: [], next: 1, eof: true });
    expect(yield* runtime.result(id)).toEqual({ status: "succeeded", value: json(7) });
    expect((yield* runtime.content(id, 0)).parts).toEqual(first.parts);
  }),
);

it.effect("reports each gap once and drains retained output even after completion", () =>
  Effect.gen(function* () {
    const { runtime, id, log, finish } = yield* start(4);
    log.append(new TextEncoder().encode("1234abcd"));
    yield* finish;
    yield* runtime.result(id);
    const first = yield* runtime.content(id, 0, { maxBytes: 2 });
    expect(first).toEqual({
      parts: [{ type: "text", text: "ab" }],
      omittedBytes: 4,
      next: 6,
      eof: false,
    });
    expect(yield* runtime.content(id, first.next)).toEqual({
      parts: [{ type: "text", text: "cd" }],
      omittedBytes: 0,
      next: 8,
      eof: true,
    });
    expect(yield* Effect.flip(runtime.observe(id, { offset: 0 }))).toBeInstanceOf(OutputExpired);
  }),
);

it.effect("wakes on cancellation even without an output channel", () =>
  Effect.gen(function* () {
    const runtime = yield* makeSupervisor();
    const id = yield* runtime.start("silent", () => ({
      execution: { kind: "silent" },
      run: Effect.never,
    }));
    expect(yield* runtime.content(id, 0, { waitMs: 0 })).toMatchObject({ parts: [], eof: false });
    const waiting = yield* Effect.forkChild(runtime.content(id, 0), { startImmediately: true });
    yield* runtime.cancel(id);
    expect(yield* Fiber.join(waiting)).toMatchObject({ parts: [], eof: true });
    expect((yield* runtime.status(id)).status).toBe("cancelled");
  }),
);

it("reads ordered prefixes, deferring whole references and partial characters", () => {
  const log = makeHistory()();
  const reference = { type: "image", source: { type: "file", path: "图片.png" } };
  const n = Buffer.byteLength(JSON.stringify(reference));
  log.append(Buffer.from("before"));
  log.appendRecord(reference);
  log.append(Buffer.from("中!"));
  log.end();

  const first = readContent(log, 0, 6 + n - 1);
  expect(first).toEqual({
    parts: [{ type: "text", text: "before" }],
    next: 6,
    omittedBytes: 0,
    eof: false,
  });
  expect(() => readContent(log, first.next, n - 1)).toThrow(/maxBytes/);
  const second = readContent(log, first.next, n + 2);
  expect(second.parts).toEqual([{ type: "reference", reference }]);
  expect(second.next).toBe(6 + n);
  const last = readContent(log, second.next, 4);
  expect(last.parts).toEqual([{ type: "text", text: "中!" }]);
  expect(last.eof).toBe(true);
  expect(readContent(log, 0, 1000)).toEqual({
    ...last,
    parts: [...first.parts, ...second.parts, ...last.parts],
  });
  expect(readContent(log, 0, 1000, 1)).toEqual(first);
  expect(() => readContent(log, first.next + 1, 1000)).toThrow(/inside/);
});

it("preserves a partial UTF-8 suffix even after invalid bytes and counts original bytes", () => {
  const log = makeHistory()();
  const text = Buffer.from("�🍎");
  log.append(Uint8Array.of(255, ...text.subarray(0, 5)));
  const first = readContent(log, 0, 100);
  expect(first.parts).toEqual([{ type: "text", text: "��", lossy: true }]);
  expect(first.next).toBe(4);
  expect(readContent(log, 1, 100).parts).toEqual([{ type: "text", text: "�" }]);
  expect(readContent(log, first.next, 100).parts).toEqual([]);
  log.append(text.subarray(5));
  log.end();
  expect(readContent(log, first.next, 100)).toEqual({
    parts: [{ type: "text", text: "🍎" }],
    next: 8,
    omittedBytes: 0,
    eof: true,
  });
  expect(log.read(0, 8)).toEqual(Uint8Array.of(255, ...text));
});

it("reports an expired range relative to each saved position", () => {
  const log = makeHistory(4)();
  log.append(Buffer.from("abcd"));
  const prefix = readContent(log, 0, 2);
  log.append(Buffer.from("efgh"));
  const resumed = readContent(log, prefix.next, 2);
  expect(resumed).toEqual({
    parts: [{ type: "text", text: "ef" }],
    omittedBytes: 2,
    next: 6,
    eof: false,
  });
  expect(readContent(log, 0, 4).omittedBytes).toBe(4);
  expect(readContent(log, resumed.next, 4).omittedBytes).toBe(0);
  expect(() => log.read(prefix.next, 1)).toThrow(/expired/);
});
