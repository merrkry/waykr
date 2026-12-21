import { Deferred, Effect, Iterable, Schema } from "effect";
import { vmMemoryLimit } from "./quickjs/protocol.js";

const MiB = 1024 * 1024;

export const replyWindow = 16 * MiB;

const positive = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)));
export const HostLimits = Schema.Struct({
  maxRunning: positive,
  activeVmBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(vmMemoryLimit))),
  snapshotBytes: positive,
  replyBytes: positive,
  historyBytes: positive,
  resultBytes: positive,
});
export type HostLimits = typeof HostLimits.Type;

// Ordinary work shares these budgets across sessions. Management has one
// separate execution, VM and reply window so it can cancel saturated work.
const defaults = {
  maxRunning: 32,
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
  const managementReplies = replies(replyWindow);
  let running = 0;
  let managing = false;
  let active = 0;
  let management = 0;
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
    managementReplies,
    acquire(manager: boolean) {
      if (manager) {
        if (managing) {
          return false;
        }
        managing = true;
      } else {
        if (running >= limits.maxRunning) {
          return false;
        }
        running++;
      }
      return true;
    },
    release(manager: boolean) {
      if (manager) {
        managing = false;
      } else {
        running--;
      }
    },
    hasVmWaiters: () => waiting.size > 0,
    // The returned release also cancels a ticket that has not run yet.
    requestVm(bytes: number, manager: boolean, ready: () => void) {
      if (
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        bytes > (manager ? vmMemoryLimit : limits.activeVmBytes)
      ) {
        throw new RangeError("QuickJS memory limit exceeds host capacity");
      }
      const ticket = { bytes, ready };
      if (manager) {
        management += bytes;
        ready();
      } else {
        waiting.add(ticket);
        wake();
      }
      return () => {
        if (manager) {
          management -= bytes;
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
      running,
      managing,
      waitingVMs: waiting.size,
      activeVmBytes: active + management,
      snapshotBytes: snapshots,
      replyBytes: normalReplies.used() + managementReplies.used(),
      historyBytes: history.used(),
      resultBytes: results.used(),
    }),
  };
}
export type Resources = ReturnType<typeof makeResources>;
