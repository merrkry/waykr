import { DatabaseSync } from "node:sqlite";
import { Effect, Predicate } from "effect";
import { asInputError, invalid } from "../input.js";

// Hold an exclusive transaction on a separate, empty file for each session.
// The OS releases it on process exit. Never unlink the file: another host
// could already have opened it, and two files would give us two owners.
export const claimSession = Effect.fn("claimSession")(function* (file: string) {
  const lock = yield* Effect.acquireRelease(
    Effect.try({ try: () => new DatabaseSync(file), catch: asInputError }),
    (db) => Effect.sync(() => db.close()),
  );
  yield* Effect.try({
    try: () => lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE"),
    catch: (error) =>
      Predicate.hasProperty(error, "errcode") && error.errcode === 5 // SQLITE_BUSY
        ? invalid("Session already active")
        : asInputError(error),
  });
});
