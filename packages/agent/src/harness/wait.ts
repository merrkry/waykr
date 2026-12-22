export const minDefaultWaitMs = 1000;
export const maxDefaultWaitMs = 5000;
const windowSize = 8;

export interface WaitObservation {
  readonly durationMs: number;
  readonly usedWaitMs: number;
  readonly timedOut: boolean;
}

/** Bounded default exec observation wait derived from recent environment latency.
 * Uses the lower median over a small sliding window so a single long build or
 * daemon does not raise the default, sustained slowdown adapts upward, and fast
 * workloads recover back to the 1000 ms baseline. */
export function makeDefaultWait(
  minMs = minDefaultWaitMs,
  maxMs = maxDefaultWaitMs,
  size = windowSize,
) {
  const samples: Array<number> = [];

  function next() {
    if (samples.length < 2) {
      return minMs;
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const median = sorted[Math.floor((sorted.length - 1) / 2)] ?? minMs;
    const raw = Math.round((median * 1.5) / 50) * 50;
    return Math.min(maxMs, Math.max(minMs, raw));
  }

  function record({ durationMs, usedWaitMs, timedOut }: WaitObservation) {
    // A timeout only gives a lower bound on the actual duration.
    const effective = timedOut ? Math.max(durationMs, usedWaitMs) * 1.5 : Math.max(0, durationMs);
    samples.push(effective);
    if (samples.length > size) {
      samples.shift();
    }
  }

  return { next, record };
}
