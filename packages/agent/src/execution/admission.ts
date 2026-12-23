import type { Lane, executionLimits } from "../resources.js";
import { Data, Deferred, Effect, Option } from "effect";

export class CapacityExceeded extends Data.TaggedError("CapacityExceeded") {}
export class ReservedSlotBusy extends Data.TaggedError("ReservedSlotBusy") {}

export interface CapacityPressure {
  type: "capacityPressure";
  resource: Normal | "maxRecords";
  limit: number;
  waiting: Array<number>;
}

export type Slot = "normal" | "reserved";

type Normal = Exclude<Lane, "reserved">;
export function makeAdmission(
  limits: typeof executionLimits & { maxRecords: number },
  onPressure: (event: CapacityPressure) => void,
) {
  const running = { maxQuickJS: 0, maxProcesses: 0, maxMcp: 0 };
  let reservedSlotInUse = false;
  const reported = new Set<Normal>();
  interface Ticket {
    parentId: number;
    lane: Normal;
    ready: Deferred.Deferred<void>;
    granted: boolean;
  }
  const waiting = new Set<Ticket>();
  function full() {
    return running.maxQuickJS + running.maxProcesses + running.maxMcp >= limits.maxRecords;
  }
  function available(lane: Normal) {
    return running[lane] < limits[lane] && !full();
  }
  function remove(ticket: Ticket) {
    waiting.delete(ticket);
    if (reported.has(ticket.lane) && !Array.from(waiting).some((w) => w.lane === ticket.lane)) {
      reported.delete(ticket.lane);
    }
  }
  function stopWaiting(parentId: number) {
    for (const ticket of waiting) {
      if (ticket.parentId === parentId) {
        remove(ticket);
        Deferred.doneUnsafe(ticket.ready, Effect.interrupt);
      }
    }
  }
  // Transfer the slot before waking its owner. A saturated backend must not
  // block independent work on another backend.
  function release(lane: Lane) {
    if (lane === "reserved") {
      reservedSlotInUse = false;
      return;
    }
    running[lane]--;
    for (const ticket of waiting) {
      if (available(ticket.lane)) {
        remove(ticket);
        running[ticket.lane]++;
        ticket.granted = true;
        Deferred.doneUnsafe(ticket.ready, Effect.void);
        break;
      }
    }
  }
  const acquire = Effect.fnUntraced(function* (lane: Lane, parentId?: number) {
    if (lane === "reserved") {
      if (reservedSlotInUse) {
        return yield* new ReservedSlotBusy();
      }
      reservedSlotInUse = true;
      return;
    }
    if (available(lane)) {
      running[lane]++;
      return;
    }
    if (parentId === undefined) {
      return yield* new CapacityExceeded();
    }
    const ready = Deferred.makeUnsafe<void>();
    const ticket: Ticket = { parentId, lane, ready, granted: false };
    waiting.add(ticket);
    yield* Effect.gen(function* () {
      const first = yield* Effect.interruptible(Effect.timeoutOption(Deferred.await(ready), 1000));
      if (Option.isNone(first)) {
        if (waiting.has(ticket) && !reported.has(lane)) {
          reported.add(lane);
          const resource = full() ? "maxRecords" : lane;
          const parents = Array.from(waiting)
            .filter((w) => w.lane === lane)
            .map((w) => w.parentId);
          onPressure({
            type: "capacityPressure",
            resource,
            limit: limits[resource],
            waiting: parents,
          });
        }
        yield* Effect.interruptible(Deferred.await(ready));
      }
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (!ticket.granted) {
            remove(ticket);
          } else if (exit._tag === "Failure") {
            release(lane);
          }
        }),
      ),
    );
  });
  return { acquire, release, stopWaiting, reservedSlotInUse: () => reservedSlotInUse };
}
