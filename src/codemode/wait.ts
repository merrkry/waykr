import { Clock, Effect } from "effect";

// All calls in a round share one deadline, including sequential calls.
// Steering ends waits without aborting the script or cancelling the operation.
export function roundWait<A, E>(
  wait: (id: number, ms: number) => Effect.Effect<A, E>,
  budgetMs: number,
  steer?: AbortSignal,
) {
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 0) throw new RangeError("Invalid wait budget");
  let deadline: number | undefined;
  const steered = Effect.callback<void>((resume) => {
    const stop = () => resume(Effect.void);
    if (steer?.aborted) return stop();
    steer?.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => steer?.removeEventListener("abort", stop));
  });
  return Effect.fnUntraced(function* (id: number, yieldMs: number = budgetMs) {
    const now = Number((yield* Clock.currentTimeNanos) / 1000000n);
    deadline ??= now + budgetMs;
    const ms = steer?.aborted ? 0 : Math.max(0, Math.min(deadline - now, yieldMs));
    if (!steer || !ms) return yield* wait(id, ms);
    return yield* Effect.raceFirst(wait(id, ms), Effect.andThen(steered, wait(id, 0)));
  });
}
