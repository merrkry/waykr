import { Data, Deferred, Effect, Option } from "effect";

export class CapacityExceeded extends Data.TaggedError("CapacityExceeded") {}
export class ReservedSlotBusy extends Data.TaggedError("ReservedSlotBusy") {}

export interface CapacityPressure {
  type: "capacityPressure";
  limit: number;
  waiting: Array<number>;
}

export type Admission = "normal" | "reserved" | { parent: number };

export function makeAdmission(limit: number, onPressure: (event: CapacityPressure) => void) {
  let running = 0;
  let reservedSlotInUse = false;
  let reported = false;
  const waiting = new Map<Deferred.Deferred<void>, number>();

  function wake() {
    const first = waiting.keys().next().value;
    if (!first) {
      reported = false;
    } else if (running < limit) {
      Deferred.doneUnsafe(first, Effect.void);
    }
  }

  // The head keeps its place until it takes the slot or is interrupted.
  // Normal submissions cannot jump ahead of children already in the queue.
  const acquire = Effect.fnUntraced(function* (mode: Admission) {
    if (mode === "reserved") {
      if (reservedSlotInUse) {
        return yield* new ReservedSlotBusy();
      }
      reservedSlotInUse = true;
      return;
    }
    if (running < limit && !waiting.size) {
      running++;
      return;
    }
    if (mode === "normal") {
      return yield* new CapacityExceeded();
    }
    const ready = Deferred.makeUnsafe<void>();
    waiting.set(ready, mode.parent);
    yield* Effect.gen(function* () {
      const first = yield* Effect.interruptible(Effect.timeoutOption(Deferred.await(ready), 1000));
      if (Option.isNone(first)) {
        if (!reported && running >= limit) {
          reported = true;
          onPressure({ type: "capacityPressure", limit, waiting: [...waiting.values()] });
        }
        yield* Effect.interruptible(Deferred.await(ready));
      }
      running++;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          waiting.delete(ready);
          wake();
        }),
      ),
    );
  });

  function release(mode: Admission) {
    if (mode === "reserved") {
      reservedSlotInUse = false;
    } else {
      running--;
      wake();
    }
  }

  return { acquire, release, reservedSlotInUse: () => reservedSlotInUse };
}
