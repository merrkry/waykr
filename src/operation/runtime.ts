import { Cause, Data, Effect, Exit, Fiber, Option, Scope } from "effect";

export class UnknownOperation extends Data.TaggedError("UnknownOperation")<{ id: number }> {}
export class SessionClosed extends Data.TaggedError("SessionClosed") {}

type Finished<A, E> =
  | { readonly status: "succeeded"; readonly value: A }
  | { readonly status: "failed"; readonly error: E | Cause.UnknownError }
  | { readonly status: "cancelled" };

export type OperationState<A, E> = { readonly status: "running" } | Finished<A, E>;

interface Entry<A, E> {
  readonly label: string;
  current: Fiber.Fiber<A, E> | Finished<A, E>;
}

function finished<A, E>(exit: Exit.Exit<A, E>): Finished<A, E> {
  if (Exit.isSuccess(exit)) return { status: "succeeded", value: exit.value };
  if (Cause.hasInterruptsOnly(exit.cause)) return { status: "cancelled" };

  const failure = Cause.findErrorOption(exit.cause);
  const error =
    Option.isSome(failure) && !Cause.hasDies(exit.cause)
      ? failure.value
      : new Cause.UnknownError(exit.cause);
  return { status: "failed", error };
}

function snapshot<A, E>({ current }: Entry<A, E>): OperationState<A, E> {
  return Fiber.isFiber(current) ? { status: "running" } : current;
}

/** Create once in the session scope. Only the caller's wait belongs to the round. */
export function makeOperations<A, E = never>() {
  return Effect.gen(function* () {
    const session = yield* Scope.fork(yield* Effect.scope, "parallel");
    const entries = new Map<number, Entry<A, E>>();
    yield* Scope.addFinalizer(
      session,
      Effect.sync(() => entries.clear()),
    );
    let nextId = 1;

    const lookup = Effect.fnUntraced(function* (id: number) {
      const entry = entries.get(id);
      if (!entry) return yield* new UnknownOperation({ id });
      return entry;
    });

    // A round interrupted during launch must never leave unregistered work.
    const start = Effect.fnUntraced(function* <R>(
      label: string,
      operation: Effect.Effect<A, E, R>,
      // Resources allocated before launch also need closing if the fiber never runs.
      onSettled?: () => void,
    ) {
      const fiber = yield* Effect.forkIn(Effect.scoped(operation), session);
      // forkIn never starts work in a closed scope. Check here so a concurrent
      // close cannot clear the registry between the check and registration.
      if (session.state._tag === "Closed") return yield* new SessionClosed();
      const entry: Entry<A, E> = { label, current: fiber };
      const id = nextId++;
      entries.set(id, entry);
      fiber.addObserver((exit) => {
        entry.current = finished(exit);
        onSettled?.();
      });
      return id;
    }, Effect.uninterruptible);

    const list = () =>
      Effect.sync(() =>
        Array.from(entries, ([id, entry]) => ({
          id,
          label: entry.label,
          status: snapshot(entry).status,
        })),
      );

    const poll = (id: number) => Effect.map(lookup(id), snapshot);

    const wait = Effect.fnUntraced(function* (id: number, budgetMs: number) {
      if (!Number.isFinite(budgetMs) || budgetMs < 0) {
        return yield* new Cause.IllegalArgumentError("Wait budget must be finite and nonnegative");
      }
      const entry = yield* lookup(id);
      if (budgetMs > 0 && Fiber.isFiber(entry.current)) {
        yield* Fiber.await(entry.current).pipe(Effect.timeoutOption(budgetMs));
      }
      return snapshot(entry);
    });

    // Request cancellation without making the caller wait for resource cleanup.
    const cancel = Effect.fnUntraced(function* (id: number) {
      const entry = yield* lookup(id);
      const caller = yield* Effect.fiberId;
      if (Fiber.isFiber(entry.current)) entry.current.interruptUnsafe(caller);
    });

    return { start, wait, poll, list, cancel };
  });
}
