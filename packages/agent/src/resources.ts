import { Deferred, Effect, Iterable, Schema } from "effect";
import { vmMemoryLimit } from "./quickjs/protocol.js";

const MiB = 1024 * 1024;

export const replyWindow = 16 * MiB;

const positive = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)));
export const HostLimits = Schema.Struct({
  maxQuickJS: positive,
  maxProcesses: positive,
  maxMcp: positive,
  activeVmBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(vmMemoryLimit))),
  snapshotBytes: positive,
  replyBytes: positive,
  historyBytes: positive,
  resultBytes: positive,
});
export type HostLimits = typeof HostLimits.Type;

// Sessions share these budgets. Keep one slot, VM and reply window free
// for a short script to inspect or cancel work when normal slots are full.
export const executionLimits = { maxQuickJS: 32, maxProcesses: 32, maxMcp: 32 };
export type Lane = keyof typeof executionLimits | "reserved";

const defaults = {
  ...executionLimits,
  activeVmBytes: 12 * vmMemoryLimit,
  snapshotBytes: 256 * MiB,
  replyBytes: 64 * MiB,
  historyBytes: 256 * MiB,
  resultBytes: 256 * MiB,
};

// A retained allocation belongs to both the session and the host FIFO.
// Either can evict it. Removing it from the other queue must be synchronous.
function retention(limit: number) {
  const oldest = new Set<() => void>();
  let used = 0;
  function retain(bytes: number, evict: () => void) {
    if (bytes > limit) {
      throw new RangeError("Allocation exceeds host retention budget");
    }
    while (bytes > limit - used) {
      Iterable.headUnsafe(oldest)();
    }
    oldest.add(evict);
    used += bytes;
    return () => {
      if (oldest.delete(evict)) {
        used -= bytes;
      }
    };
  }
  return { limit, retain, used: () => used };
}

function replies(limit: number) {
  let used = 0;
  let changed = Deferred.makeUnsafe<void>();
  return {
    limit,
    used: () => used,
    reserve(bytes: number) {
      if (bytes > limit - used) {
        return false;
      }
      used += bytes;
      return true;
    },
    drain: () => Deferred.await(changed),
    release(bytes: number) {
      if (!bytes) {
        return;
      }
      used -= bytes;
      const previous = changed;
      changed = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(previous, Effect.void);
    },
  };
}

export function makeResources(options: HostLimits = {}) {
  const limits = { ...defaults, ...options };
  if (
    !Schema.is(HostLimits)(limits) ||
    Object.keys(options).some((key) => !Object.hasOwn(defaults, key))
  ) {
    throw new RangeError("Invalid host limits");
  }
  const history = retention(limits.historyBytes);
  const results = retention(limits.resultBytes);
  const normalReplies = replies(limits.replyBytes);
  const reservedReplies = replies(replyWindow);
  const running = { maxQuickJS: 0, maxProcesses: 0, maxMcp: 0 };
  let reservedSlotInUse = false;
  let active = 0;
  let reservedVmBytes = 0;
  let snapshots = 0;
  const waiting = new Set<{ bytes: number; ready: () => void }>();

  function wake() {
    for (const ticket of waiting) {
      if (ticket.bytes > limits.activeVmBytes - active) {
        break;
      }
      waiting.delete(ticket);
      active += ticket.bytes;
      ticket.ready();
    }
  }

  return {
    history,
    results,
    normalReplies,
    reservedReplies,
    acquire(lane: Lane) {
      if (lane === "reserved") {
        if (reservedSlotInUse) {
          return false;
        }
        reservedSlotInUse = true;
      } else {
        if (running[lane] >= limits[lane]) {
          return false;
        }
        running[lane]++;
      }
      return true;
    },
    release(lane: Lane) {
      if (lane === "reserved") {
        reservedSlotInUse = false;
      } else {
        running[lane]--;
      }
    },
    hasVmWaiters: () => waiting.size > 0,
    // The returned release also cancels a ticket that has not run yet.
    requestVm(bytes: number, reserved: boolean, ready: () => void) {
      if (
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        bytes > (reserved ? vmMemoryLimit : limits.activeVmBytes)
      ) {
        throw new RangeError("QuickJS memory limit exceeds host capacity");
      }
      const ticket = { bytes, ready };
      if (reserved) {
        reservedVmBytes += bytes;
        ready();
      } else {
        waiting.add(ticket);
        wake();
      }
      return () => {
        if (reserved) {
          reservedVmBytes -= bytes;
        } else {
          if (!waiting.delete(ticket)) {
            active -= bytes;
          }
          wake();
        }
      };
    },
    reserveSnapshot(bytes: number) {
      if (bytes > limits.snapshotBytes - snapshots) {
        return false;
      }
      snapshots += bytes;
      return true;
    },
    releaseSnapshot(bytes: number) {
      snapshots -= bytes;
    },
    usage: () => ({
      running: running.maxQuickJS + running.maxProcesses + running.maxMcp,
      reservedSlotInUse,
      waitingVMs: waiting.size,
      activeVmBytes: active + reservedVmBytes,
      snapshotBytes: snapshots,
      replyBytes: normalReplies.used() + reservedReplies.used(),
      historyBytes: history.used(),
      resultBytes: results.used(),
    }),
  };
}
export type Resources = ReturnType<typeof makeResources>;
