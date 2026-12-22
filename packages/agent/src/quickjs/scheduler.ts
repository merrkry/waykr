export type PoolPriority = "normal" | "reserved";

export const defaults = {
  warmWorkers: 1,
  parkDelayMs: 50,
  queuedHoldMs: 2,
  quantumMs: 10,
  overflowDelayMs: 15,
  idleShrinkMs: 1000,
  cancelGraceMs: 500,
};

export type PoolOptions = Partial<typeof defaults>;

interface Resident {
  since: number;
  quantumStart: number;
  ready: boolean;
  needed: boolean;
  vmPressure?: boolean;
}

export class RunQueue<T extends { readonly priority: PoolPriority }> {
  readonly #reserved = new Set<T>();
  readonly #normal = new Set<T>();
  #waitingSince = 0;

  constructor(readonly config: typeof defaults) {}

  get size() {
    return this.#reserved.size + this.#normal.size;
  }

  get urgent() {
    return this.#reserved.size;
  }

  add(item: T, now: number) {
    if (item.priority === "reserved") {
      this.#reserved.add(item);
      return;
    }
    if (!this.#normal.size) {
      this.#waitingSince = now;
    }
    this.#normal.add(item);
  }

  remove(item: T, now: number) {
    if (this.#normal.values().next().value === item) {
      this.#waitingSince = now;
    }
    this.#normal.delete(item);
    this.#reserved.delete(item);
  }

  take(now: number) {
    const next = this.#reserved.values().next().value ?? this.#normal.values().next().value;
    if (next) {
      this.remove(next, now);
    }
    return next;
  }

  drain() {
    const items = [...this.#reserved, ...this.#normal];
    this.#reserved.clear();
    this.#normal.clear();
    return items;
  }

  // A ready reply can keep its VM hot until a waiter needs the worker.
  // A new turn must never restart the same VM's quantum.
  resident(now: number, { since, quantumStart, ready, needed, vmPressure }: Resident) {
    const { parkDelayMs, quantumMs, queuedHoldMs } = this.config;
    const quantumEnd = quantumStart + quantumMs;
    if (ready) {
      return this.urgent || ((this.size || vmPressure) && now >= quantumEnd)
        ? { action: "evict" as const }
        : { action: "deliver" as const };
    }
    const idle = since + parkDelayMs;
    const wakeAt = needed || vmPressure ? Math.min(idle, since + queuedHoldMs, quantumEnd) : idle;
    return wakeAt <= now ? { action: "evict" as const } : { action: "hold" as const, wakeAt };
  }

  // Called after idle workers have taken work. Neither parking nor dropping a
  // VM guarantees that the worker will become available in time.
  capacity(now: number, bootingSince: ReadonlyArray<number>, occupiedSince: ReadonlyArray<number>) {
    const delay = this.config.overflowDelayMs;
    const booting = bootingSince.length;
    if (this.urgent || !this.size) {
      return { spawn: Math.max(0, this.urgent - booting), wakeAt: Infinity };
    }
    if (!occupiedSince.length) {
      return { spawn: booting ? 0 : 1, wakeAt: Infinity };
    }
    const unmet = this.size - booting;
    if (unmet <= 0) {
      return { spawn: 0, wakeAt: Infinity };
    }

    // Expand when all workers stall OR the same head keeps waiting across
    // short turns. Probe gently first, then double bounded waves if unmet
    // demand stays stalled while earlier probes are still booting.
    const deadline = Math.min(this.#waitingSince, Math.max(...occupiedSince)) + delay;
    const readyAt = booting ? Math.max(deadline, Math.max(...bootingSince) + delay) : deadline;
    if (now < readyAt) {
      return { spawn: 0, wakeAt: readyAt };
    }
    const blocked = occupiedSince.filter((since) => now - since >= delay).length;
    const target = booting
      ? Math.max(blocked > 1 ? blocked * 2 : 2, booting * 2)
      : blocked > 1
        ? blocked * 2
        : 1;
    const spawn = Math.min(unmet, target);
    const wakeAt = unmet > spawn ? now + delay : Infinity;
    return { spawn, wakeAt };
  }
}
