export type PoolPriority = "normal" | "management";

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
  readonly #management = new Set<T>();
  readonly #normal = new Set<T>();
  #waitingSince = 0;

  constructor(readonly config: typeof defaults) {}

  get size() {
    return this.#management.size + this.#normal.size;
  }

  get urgent() {
    return this.#management.size;
  }

  add(item: T, now: number) {
    if (item.priority === "management") {
      this.#management.add(item);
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
    this.#management.delete(item);
  }

  take(now: number) {
    const next = this.#management.values().next().value ?? this.#normal.values().next().value;
    if (next) {
      this.remove(next, now);
    }
    return next;
  }

  drain() {
    const items = [...this.#management, ...this.#normal];
    this.#management.clear();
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
  capacity(now: number, booting: number, occupiedSince: ReadonlyArray<number>) {
    const delay = this.config.overflowDelayMs;
    if (this.urgent || booting || !this.size) {
      return { spawn: Math.max(0, this.urgent - booting), wakeAt: Infinity };
    }
    if (!occupiedSince.length) {
      return { spawn: 1, wakeAt: Infinity };
    }

    // Expand when all workers stall OR the same head keeps waiting across
    // short turns. A single blocker warrants a probe, several justify a burst.
    const deadline = Math.min(this.#waitingSince, Math.max(...occupiedSince)) + delay;
    if (now < deadline) {
      return { spawn: 0, wakeAt: deadline };
    }
    const blocked = occupiedSince.filter((since) => now - since >= delay).length;
    return { spawn: Math.min(this.size, blocked > 1 ? blocked * 2 : 1), wakeAt: Infinity };
  }
}
