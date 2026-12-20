import { Effect } from "effect";
import { asInputError, invalid } from "../input.js";
import { tryLock } from "../lock.js";

export const claimSession = Effect.fn("claimSession")(function* (file: string) {
  const lock = yield* Effect.acquireRelease(
    Effect.try({ try: () => tryLock(file), catch: asInputError }),
    (db) => Effect.sync(() => db?.close()),
  );
  if (!lock) {
    return yield* invalid("Session already active");
  }
});
