import { expect, it } from "@effect/vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { vi } from "vitest";
import { makeCacheStats } from "./cache.js";

function reply(input: number, cacheRead = 0, cacheWrite = 0) {
  const message = fauxAssistantMessage("ok");
  Object.assign(message.usage, { input, cacheRead, cacheWrite, output: 100 });
  return message;
}

it("keeps the run totals after recent samples expire and isolates snapshots", () => {
  const cache = makeCacheStats();
  for (let i = 0; i < 100; i++) {
    cache.start(undefined);
    cache.finish(i === 0 ? reply(1000, 0, 1000) : reply(100, 900));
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
  cache.start(300_000);
  vi.advanceTimersByTime(60_000);
  cache.finish(reply(0, 0, 1000));
  expect(cache.snapshot().estimatedRemainingMs).toBe(240_000);
  vi.advanceTimersByTime(250_000);
  expect(cache.snapshot().estimatedRemainingMs).toBe(0);
  cache.start(undefined);
  cache.finish(reply(1000, 500));
  expect(cache.snapshot().longestHitGapMs).toBe(310_000);
  expect(cache.snapshot().estimatedRemainingMs).toBeUndefined();
  vi.advanceTimersByTime(500_000);
  cache.start(undefined);
  cache.finish({ ...reply(100, 500), responseModel: "another" });
  expect(cache.snapshot().longestHitGapMs).toBe(310_000);
});

it("distinguishes missing counters, zero hits, and failed requests", () => {
  const cache = makeCacheStats();
  cache.start(undefined);
  cache.finish(reply(500));
  expect(cache.snapshot().hitRate).toBeUndefined();
  cache.start(300_000);
  cache.finish(reply(500, 250));
  cache.start(300_000);
  cache.finish(reply(500));
  expect(cache.snapshot().recent.at(-1)?.hitRate).toBe(0);
  cache.start(300_000);
  cache.finish({ ...reply(0), stopReason: "error" });
  const stats = cache.snapshot();
  expect(stats.recent.at(-1)?.hitRate).toBeUndefined();
  expect(stats.estimatedRemainingMs).toBeUndefined();
  expect(stats.hitRate).toBe(250 / 1750);
});
