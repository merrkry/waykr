import { describe, expect, it } from "@effect/vitest";
import { makeDefaultWait, maxDefaultWaitMs, minDefaultWaitMs } from "./wait.js";

describe("makeDefaultWait", () => {
  it("stays at the baseline for fast commands and isolated long-running outliers", () => {
    const wait = makeDefaultWait();
    expect(wait.next()).toBe(minDefaultWaitMs);
    // A single hanging command must not raise the default.
    wait.record({ durationMs: 1000, usedWaitMs: 1000, timedOut: true });
    expect(wait.next()).toBe(minDefaultWaitMs);
    // Mixed workload: mostly fast with occasional timeouts stays at baseline.
    for (let i = 0; i < 4; i++) {
      wait.record({ durationMs: 80, usedWaitMs: wait.next(), timedOut: false });
    }
    wait.record({ durationMs: 1000, usedWaitMs: wait.next(), timedOut: true });
    wait.record({ durationMs: 90, usedWaitMs: wait.next(), timedOut: false });
    expect(wait.next()).toBe(minDefaultWaitMs);
  });

  it("adapts upward under sustained slowdown and recovers when commands speed up", () => {
    const wait = makeDefaultWait();
    // Sustained 1400 ms commands time out twice at 1000 ms, then finish cleanly.
    wait.record({ durationMs: 1000, usedWaitMs: 1000, timedOut: true });
    wait.record({ durationMs: 1000, usedWaitMs: 1000, timedOut: true });
    const raised = wait.next();
    expect(raised).toBeGreaterThan(1400);
    expect(raised).toBeLessThanOrEqual(maxDefaultWaitMs);

    for (let i = 0; i < 6; i++) {
      wait.record({ durationMs: 1400, usedWaitMs: wait.next(), timedOut: false });
    }
    expect(wait.next()).toBe(2100);

    // Once commands return to 100 ms, the sliding window recovers to baseline.
    for (let i = 0; i < 5; i++) {
      wait.record({ durationMs: 100, usedWaitMs: wait.next(), timedOut: false });
    }
    expect(wait.next()).toBe(minDefaultWaitMs);
  });

  it("remains strictly bounded when commands never exit", () => {
    const wait = makeDefaultWait();
    for (let i = 0; i < 12; i++) {
      const budget = wait.next();
      wait.record({ durationMs: budget, usedWaitMs: budget, timedOut: true });
      expect(wait.next()).toBeLessThanOrEqual(maxDefaultWaitMs);
    }
    expect(wait.next()).toBe(maxDefaultWaitMs);
  });
});
