import { expect, it } from "@effect/vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { vi } from "vitest";
import { makeCacheStats } from "./cache.js";

function reply(input: number, cacheRead = 0, cacheWrite = 0) {
  const message = fauxAssistantMessage("ok");
  message.usage = { ...message.usage, input, cacheRead, cacheWrite, output: 100 };
  return message;
}

it("keeps the run totals after recent samples expire and isolates snapshots", () => {
  const cache = makeCacheStats();
  for (let i = 0; i < 100; i++) {
    cache.record(i === 0 ? reply(1000, 0, 1000) : reply(100, 900), Date.now());
  }
  const stats = cache.snapshot();
  expect(stats.recent.length).toBeLessThan(100);
  expect(stats.recent.at(-1)?.hitRate).toBe(0.9);
  expect(stats.hitRate).toBe(89_100 / 101_000);
  expect(stats.requests).toBe(100);
  expect(stats.cacheWrite).toBe(1000);
  expect(stats.estimatedRemainingMs).toBeUndefined();
  stats.recent[0]!.cacheRead = -1;
  expect(cache.snapshot().recent[0]?.cacheRead).toBe(900);
});

it("counts down from the start of inference and separates hit intervals from TTL", ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const cache = makeCacheStats();
  const startedAt = Date.now();
  vi.advanceTimersByTime(60_000);
  cache.record(reply(0, 0, 1000), startedAt, 300_000);
  expect(cache.snapshot().estimatedRemainingMs).toBe(240_000);
  vi.advanceTimersByTime(250_000);
  expect(cache.snapshot().estimatedRemainingMs).toBe(0);
  cache.record(reply(1000, 500), Date.now());
  expect(cache.snapshot().longestHitGapMs).toBe(310_000);
  expect(cache.snapshot().estimatedRemainingMs).toBeUndefined();
  vi.advanceTimersByTime(500_000);
  cache.record({ ...reply(100, 500), responseModel: "another" }, Date.now());
  expect(cache.snapshot().longestHitGapMs).toBe(310_000);
});

it("distinguishes missing counters, zero hits, and failed requests", () => {
  const cache = makeCacheStats();
  cache.record(reply(500), Date.now());
  expect(cache.snapshot().hitRate).toBeUndefined();
  cache.record(reply(500, 250), Date.now(), 300_000);
  cache.record(reply(500), Date.now(), 300_000);
  expect(cache.snapshot().recent.at(-1)?.hitRate).toBe(0);
  cache.record({ ...reply(0), stopReason: "error" }, Date.now(), 300_000);
  const stats = cache.snapshot();
  expect(stats.recent.at(-1)?.hitRate).toBeUndefined();
  expect(stats.estimatedRemainingMs).toBeUndefined();
  expect(stats.hitRate).toBe(250 / 1750);
});

const append = { phase: "append", noticeTokens: 0 } as const;

it("measures loss against proven reuse and ignores a large new suffix and breakpoint noise", () => {
  const cache = makeCacheStats();
  const read = (input: number, hits: number) =>
    cache.check(cache.record(reply(input, hits), 1), append, true);
  expect(read(8000, 0)).toBeUndefined();
  expect(read(8000, 0)).toBeUndefined();
  expect(read(100, 8000)).toBeUndefined();
  expect(read(50_000, 8000)).toBeUndefined();
  expect(read(60_000, 6600)).toBeUndefined();
  expect(read(60_000, 3000)).toMatchObject({ expectedRead: 6600, cacheRead: 3000 });
  expect(read(70_000, 1976)).toBeUndefined();
  expect(read(70_000, 0)).toMatchObject({ expectedRead: 1976, cacheRead: 0 });
});

it("limits reuse to the stable prefix through notices, summary passes and compaction", () => {
  const cache = makeCacheStats();
  cache.check(cache.record(reply(0, 0, 20_000), 0), { phase: "append", noticeTokens: 10_000 });
  expect(cache.check(cache.record(reply(50, 10_000), 1), append)).toBeUndefined();
  expect(
    cache.check(cache.record(reply(50, 0, 6000), 2), { phase: "summary", sharedTokens: 300 }),
  ).toBeUndefined();
  expect(
    cache.check(cache.record(reply(50, 0, 8000), 3), { phase: "summary", sharedTokens: 4000 }),
  ).toMatchObject({
    phase: "summary",
    expectedRead: 4000,
    gapMs: 1,
  });
  expect(
    cache.check(cache.record(reply(5000, 3000), 4), {
      phase: "post_compaction",
      sharedTokens: 3000,
      noticeTokens: 0,
    }),
  ).toBeUndefined();
  expect(cache.check(cache.record(reply(8000), 5), append, true)).toMatchObject({
    phase: "append",
    expectedRead: 3000,
    gapMs: 1,
  });
});

it("does not refresh conversation TTL on summary requests or assume a refreshed prompt matches", () => {
  for (const [gap, sharedTokens, warn] of [
    [299_999, 3000, true],
    [300_000, 3000, false],
    [1, 0, false],
  ] as const) {
    const cache = makeCacheStats();
    cache.check(cache.record(reply(0, 9000), 0), append);
    cache.check(cache.record(reply(4000), gap), { phase: "summary", sharedTokens: 0 });
    const result = cache.check(
      cache.record(reply(5000), gap),
      { phase: "post_compaction", sharedTokens, noticeTokens: 0 },
      true,
    );
    expect(!!result).toBe(warn);
    if (warn) {
      expect(result).toMatchObject({ expectedRead: 3000, gapMs: gap });
    }
  }
});

it("breaks comparisons on expiry, clock rollback, provider or served model changes and missing data", () => {
  for (const [message, time] of [
    [reply(8000), 1001],
    [reply(8000), 0],
    [{ ...reply(8000), provider: "other" }, 2],
    [{ ...reply(8000), responseModel: "other" }, 2],
    [reply(0), 2],
  ] as const) {
    const cache = makeCacheStats();
    cache.check(cache.record(reply(0, 8000), 1, 1000), append);
    expect(cache.check(cache.record(message, time), append, true)).toBeUndefined();
    expect(cache.check(cache.record(reply(8000), 3), append, true)).toBeUndefined();
  }
});
