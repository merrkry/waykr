import { SessionError } from "@waykr/client/contract";
import { Effect } from "effect";
import { asInputError } from "../input.js";
import { tryLock } from "../lock.js";

export const claimSession = Effect.fn("claimSession")(function* (file: string) {
  const lock = yield* Effect.acquireRelease(
    Effect.try({ try: () => tryLock(file), catch: asInputError }),
    (db) => Effect.sync(() => db?.close()),
  );
  if (!lock) {
    return yield* new SessionError({ code: "busy" });
  }
});
