import { expect, it } from "vitest";
import { defaults, RunQueue } from "./scheduler.js";
import type { PoolPriority } from "./scheduler.js";

const config = { ...defaults, overflowDelayMs: 20, quantumMs: 8, queuedHoldMs: 3, parkDelayMs: 50 };

function backlog(count: number) {
  const queue = new RunQueue<{ priority: PoolPriority }>(config);
  for (let i = 0; i < count; i++) {
    queue.add({ priority: "normal" }, 100);
  }
  return queue;
}

it("gives the reserved slot the next worker and starts missing capacity without waiting for eviction", () => {
  const queue = backlog(1);
  const a = { priority: "reserved" as const };
  const b = { priority: "reserved" as const };
  queue.add(a, 101);
  queue.add(b, 102);
  expect(queue.capacity(102, [100], [101]).spawn).toBe(1);
  expect(
    queue.resident(102, { since: 100, quantumStart: 100, ready: true, needed: true }).action,
  ).toBe("evict");
  expect(queue.take(103)).toBe(a);
  expect(queue.take(104)).toBe(b);
  expect(queue.capacity(104, [], [103]).wakeAt).toBe(120);
});

it("keeps the normal head's deadline through short turns and cancellation behind it", () => {
  const queue = backlog(2);
  const tail = { priority: "normal" as const };
  queue.add(tail, 101);
  queue.remove(tail, 113);
  expect(queue.capacity(119, [], [118])).toEqual({ spawn: 0, wakeAt: 120 });
  expect(queue.capacity(120, [], [119]).spawn).toBe(1);
  queue.take(121);
  expect(queue.capacity(125, [], [125]).wakeAt).toBe(141);
});

it("probes a single blocker once and expands in parallel for sustained contention", () => {
  const queue = backlog(8);
  expect(queue.capacity(100, [], []).spawn).toBe(1);
  expect(queue.capacity(100, [100], []).spawn).toBe(0);
  expect(queue.capacity(100, [], [10]).spawn).toBe(1);
  expect(queue.capacity(100, [], [10]).wakeAt).toBe(120);
  expect(queue.capacity(100, [], [10, 99]).spawn).toBe(0);
  expect(queue.capacity(120, [], [10, 99]).spawn).toBeGreaterThan(1);
  // While a probe is still young, wait one overflow delay before launching the next wave.
  expect(queue.capacity(120, [115], [10, 99])).toEqual({ spawn: 0, wakeAt: 135 });
  // Once the probe ages past the delay with unmet demand remaining, launch the next bounded wave.
  expect(queue.capacity(135, [115], [10, 99]).spawn).toBeGreaterThan(1);
  // Stop expanding once booting workers already cover the queue.
  expect(backlog(2).capacity(140, [100, 100], [10])).toEqual({ spawn: 0, wakeAt: Infinity });
  expect(backlog(2).capacity(120, [], [10, 99]).spawn).toBe(2);
});

it("bounds hot replies by a shared quantum and parks only when the grace expires", () => {
  const queue = backlog(1);
  expect(
    queue.resident(105, { since: 105, quantumStart: 100, ready: true, needed: true }).action,
  ).toBe("deliver");
  expect(
    queue.resident(107, { since: 107, quantumStart: 100, ready: false, needed: true }),
  ).toEqual({ action: "hold", wakeAt: 108 });
  expect(
    queue.resident(108, { since: 108, quantumStart: 100, ready: true, needed: true }).action,
  ).toBe("evict");
  expect(
    queue.resident(103, { since: 100, quantumStart: 100, ready: false, needed: true }).action,
  ).toBe("evict");
  queue.take(110);
  expect(
    queue.resident(115, { since: 110, quantumStart: 100, ready: false, needed: false }),
  ).toEqual({ action: "hold", wakeAt: 160 });
  expect(
    queue.resident(160, { since: 110, quantumStart: 100, ready: false, needed: false }).action,
  ).toBe("evict");
});

it("yields a hot VM to a host waiter even when no local worker is needed", () => {
  const queue = backlog(0);
  const vm = { since: 105, quantumStart: 100, needed: false, ready: true };
  expect(queue.resident(108, vm).action).toBe("deliver");
  expect(queue.resident(107, { ...vm, vmPressure: true }).action).toBe("deliver");
  expect(queue.resident(108, { ...vm, vmPressure: true }).action).toBe("evict");
});
