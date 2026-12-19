import { Cause, Clock, Data, Deferred, Effect, Exit, Iterable, Scope } from "effect";
import type { Fiber } from "effect";
import { makeAdmission } from "./admission.js";
import type { Admission, CapacityPressure } from "./admission.js";
import { makeOutputConsumer } from "./consumer.js";
import type { Output, NextOptions } from "./consumer.js";
import { asInputError, makeHistory } from "./history.js";
import type { History } from "./history.js";
import { storeResult } from "./result.js";
import type { InvalidResult, Payload, ResultTooLarge, StoredResult } from "./result.js";

export class UnknownExecution extends Data.TaggedError("UnknownExecution")<{ id: number }> {}
export class ExecutionExpired extends Data.TaggedError("ExecutionExpired")<{ id: number }> {}
export class OutputExpired extends Data.TaggedError("OutputExpired")<{
  id: number;
  offset: number;
  start: number;
}> {
  override get message() {
    return `Output expired at byte ${this.offset}. First available byte is ${this.start}`;
  }
}
export class ResultExpired extends Data.TaggedError("ResultExpired")<{ id: number }> {}
export class ExecutionRunning extends Data.TaggedError("ExecutionRunning")<{ id: number }> {}
export class SupervisorClosed extends Data.TaggedError("SupervisorClosed") {}
export { CapacityExceeded } from "./admission.js";

export interface Execution {
  readonly kind: string;
  readonly output?: Output;
}

export interface Launch<B extends Execution> {
  readonly execution: B;
  readonly run: Effect.Effect<Payload, Error | Payload, Scope.Scope>;
  readonly onSettled?: () => void;
}

export type Prepare<B extends Execution> = (
  open: (limit?: number) => History,
  id: number,
) => Launch<B>;

const defaults = {
  maxRunning: 32,
  managementTimeoutMs: 2000,
  maxRecords: 1024,
  maxResultBytes: 8 * 1024 * 1024,
  resultBytes: 64 * 1024 * 1024,
  historyBytes: 64 * 1024 * 1024,
};

export type Limits = Partial<typeof defaults>;
type DeliveryError = InvalidResult | ResultTooLarge;
type State =
  | {
      status: "running";
      fiber: Fiber.Fiber<Payload, Error | Payload>;
      done: Deferred.Deferred<StoredResult, DeliveryError | SupervisorClosed>;
    }
  | { status: StoredResult["status"]; error?: DeliveryError };

interface Entry<B extends Execution> {
  id: number;
  label: string;
  execution: B;
  channels: Array<History>;
  state: State;
}

export interface Observation {
  waitMs?: number;
  offset?: number;
  maxBytes?: number;
}

export const makeSupervisor = <B extends Execution = Execution>(
  options: Limits = {},
  onPressure: (event: CapacityPressure) => void = () => {},
  generation = 0,
) =>
  Effect.gen(function* () {
    const limits = { ...defaults, ...options };
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`Invalid ${name}`);
      }
    }

    const scope = yield* Scope.fork(yield* Effect.scope);
    const open = makeHistory(limits.historyBytes);
    const entries = new Map<number, Entry<B>>();
    // Both queues are ordered by completion. Looking up a result never extends its lifetime.
    const completed = new Set<number>();
    const results = new Map<number, StoredResult>();
    let resultBytes = 0;
    // A replayed conversation can contain numeric handles from prior supervisors.
    const range = 2 ** 26;
    const firstId = generation * range + 1;
    const lastId = (generation + 1) * range;
    if (!Number.isSafeInteger(lastId) || !Number.isSafeInteger(generation) || generation < 0) {
      return yield* new Cause.IllegalArgumentError("Invalid supervisor generation");
    }
    let nextId = firstId;
    const slots = makeAdmission(Math.min(limits.maxRunning, limits.maxRecords), onPressure);
    const closed = () => scope.state._tag === "Closed";

    function dropResult(id: number) {
      const stored = results.get(id);
      if (stored) {
        resultBytes -= stored.size;
        results.delete(id);
      }
    }

    function forget(id: number) {
      const entry = entries.get(id);
      if (!entry) {
        return;
      }
      for (const channel of entry.channels) {
        channel.dispose();
      }
      dropResult(id);
      completed.delete(id);
      entries.delete(id);
    }

    // Stop all backends before disposing their channels.
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        for (const id of entries.keys()) {
          forget(id);
        }
      }),
    );
    const workers = yield* Scope.fork(scope, "parallel");
    const shutdown = Scope.close(scope, Exit.void);

    const lookup = Effect.fnUntraced(function* (id: number) {
      if (closed()) {
        return yield* new SupervisorClosed();
      }
      const entry = entries.get(id);
      if (entry) {
        return entry;
      }
      if (Number.isSafeInteger(id) && id >= firstId && id < nextId) {
        return yield* new ExecutionExpired({ id });
      }
      return yield* new UnknownExecution({ id });
    });

    function settle(entry: Entry<B>, exit: Exit.Exit<Payload, Error | Payload>, mode: Admission) {
      if (entry.state.status !== "running") {
        return;
      }
      const { done } = entry.state;
      // Closing a channel can immediately resume a waiting consumer. Publish
      // the terminal state and result before waking it.
      const closeChannels = () => {
        slots.release(mode);
        for (const channel of entry.channels) {
          channel.end();
        }
      };
      if (!entries.has(entry.id)) {
        closeChannels();
        Deferred.doneUnsafe(done, Effect.fail(new SupervisorClosed()));
        return;
      }
      completed.add(entry.id);
      const stored = storeResult(exit, Math.min(limits.maxResultBytes, limits.resultBytes));
      if ("_tag" in stored) {
        entry.state = { status: Exit.isSuccess(exit) ? "succeeded" : "failed", error: stored };
        closeChannels();
        Deferred.doneUnsafe(done, Effect.fail(stored));
        return;
      }
      entry.state = { status: stored.status };
      while (resultBytes + stored.size > limits.resultBytes) {
        dropResult(Iterable.headUnsafe(results.keys()));
      }
      results.set(entry.id, stored);
      resultBytes += stored.size;
      closeChannels();
      // Existing waiters receive this copy even if the registry evicts it before they resume.
      Deferred.doneUnsafe(done, Effect.succeed(stored));
    }

    // Keep the observer outside start so it cannot retain the preparation
    // closure and its input for the lifetime of a suspended execution.
    function onExit(entry: Entry<B>, mode: Admission, onSettled: Launch<B>["onSettled"]) {
      return (exit: Exit.Exit<Payload, Error | Payload>) => {
        try {
          onSettled?.();
        } catch (error) {
          exit = Exit.die(error);
        }
        settle(entry, exit, mode);
      };
    }

    const start = Effect.fnUntraced(function* (
      label: string,
      prepare: Prepare<B>,
      mode: Admission = "normal",
    ) {
      if (closed()) {
        return yield* new SupervisorClosed();
      }
      yield* slots.acquire(mode);
      if (closed()) {
        slots.release(mode);
        return yield* new SupervisorClosed();
      }
      if (nextId > lastId) {
        slots.release(mode);
        return yield* new Cause.IllegalArgumentError("Execution ID range exhausted");
      }
      const id = nextId++;
      const channels: Array<History> = [];
      const prepared = yield* Effect.exit(
        Effect.sync(() =>
          prepare((limit) => {
            const channel = open(limit);
            channels.push(channel);
            return channel;
          }, id),
        ),
      );
      if (Exit.isFailure(prepared)) {
        for (const channel of channels) {
          channel.dispose();
        }
        slots.release(mode);
        return yield* Effect.failCause(prepared.cause);
      }
      const { execution, run, onSettled } = prepared.value;
      const task = Effect.scoped(run);
      const fiber = yield* Effect.forkIn(
        mode === "management" ? Effect.timeout(task, limits.managementTimeoutMs) : task,
        workers,
      );
      if (closed()) {
        fiber.addObserver(() => {
          for (const channel of channels) {
            channel.dispose();
          }
          slots.release(mode);
          onSettled?.();
        });
        return yield* new SupervisorClosed();
      }
      // Reserve space for the management record even when all other records are live.
      const records = limits.maxRecords + Number(slots.managing());
      while (entries.size >= records) {
        forget(Iterable.headUnsafe(completed));
      }
      const entry: Entry<B> = {
        id,
        // A substring can keep the entire source program alive.
        label: Array.from(label.slice(0, 256)).join(""),
        execution,
        channels,
        state: { status: "running", fiber, done: Deferred.makeUnsafe() },
      };
      entries.set(id, entry);
      fiber.addObserver(onExit(entry, mode, onSettled));
      return id;
    }, Effect.uninterruptible);

    const summary = ({ id, label, execution, state }: Entry<B>) => ({
      id,
      label,
      kind: execution.kind,
      status: state.status,
      resultAvailable: results.has(id),
    });

    const observe = Effect.fnUntraced(function* (id: number, options: Observation = {}) {
      const { waitMs = 0, offset, maxBytes = 4096 } = options;
      if (
        !Number.isSafeInteger(waitMs) ||
        waitMs < 0 ||
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0 ||
        (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))
      ) {
        return yield* new Cause.IllegalArgumentError("Invalid observation budget or offset");
      }
      const entry = yield* lookup(id);
      if (waitMs && entry.state.status === "running") {
        yield* Deferred.await(entry.state.done).pipe(Effect.ignore, Effect.timeoutOption(waitMs));
      }
      if (!entries.has(id)) {
        return yield* new ExecutionExpired({ id });
      }
      const { output } = entry.execution;
      if (!output) {
        return { ...summary(entry), output: undefined };
      }
      const { start, bytes, eof } = output.info();
      const from = offset ?? start;
      if (from < start) {
        return yield* new OutputExpired({ id, offset: from, start });
      }
      if (from > bytes) {
        return yield* new Cause.IllegalArgumentError("Offset exceeds output size");
      }
      const page = yield* Effect.try({
        try: () => output.readPage(from, maxBytes),
        catch: asInputError,
      });
      return { ...summary(entry), output: { start, ...page, eof: eof && page.next === bytes } };
    });

    function makeConsumer() {
      const read = makeOutputConsumer();
      const page = (entry: Entry<B>, maxBytes: number) =>
        Effect.try({
          try: () => {
            const { output } = entry.execution;
            if (output) {
              return read(output, maxBytes);
            }
            return {
              part: undefined,
              omittedBytes: 0,
              eof: entry.state.status !== "running",
              commit: () => true,
              more: false,
            };
          },
          catch: asInputError,
        });
      const peek = Effect.fnUntraced(function* (id: number, maxBytes: number) {
        const entry = yield* lookup(id);
        const pending = yield* page(entry, maxBytes);
        return { ...summary(entry), ...pending };
      });
      const next = Effect.fnUntraced(function* (
        id: number,
        { waitMs = 1000, maxBytes = 4096 }: NextOptions = {},
      ) {
        if (
          !Number.isSafeInteger(waitMs) ||
          waitMs < 0 ||
          !Number.isSafeInteger(maxBytes) ||
          maxBytes < 1
        ) {
          return yield* new Cause.IllegalArgumentError("Invalid next budget");
        }
        const deadline = waitMs ? (yield* Clock.currentTimeMillis) + waitMs : 0;
        while (true) {
          const entry = yield* lookup(id);
          const { output } = entry.execution;
          const seen = output?.info().bytes ?? 0;
          const { part, omittedBytes, eof, commit } = yield* page(entry, maxBytes);
          if (!commit()) {
            continue;
          }
          const state = {
            ...summary(entry),
            omittedBytes,
            eof,
            chunk: part?.type === "text" ? part.text : "",
            ...(part?.type === "text" && part.lossy && { lossy: part.lossy }),
            ...(part?.type === "reference" && { reference: part.reference }),
          };
          if (!waitMs || part || omittedBytes || eof || entry.state.status !== "running") {
            return state;
          }
          // A competing reader may win the wakeup, or a UTF-8 character may
          // span multiple writes. Both cases share the original deadline.
          const remaining = deadline - (yield* Clock.currentTimeMillis);
          if (remaining <= 0) {
            return state;
          }
          const ready = output
            ? output.waitFor(seen)
            : Effect.ignore(Deferred.await(entry.state.done));
          yield* Effect.timeoutOption(ready, remaining);
        }
      });
      return { next, peek };
    }

    const result = Effect.fnUntraced(function* (id: number) {
      const { state } = yield* lookup(id);
      if (state.status === "running") {
        return (yield* Deferred.await(state.done)).read();
      }
      if (state.error) {
        return yield* state.error;
      }
      const stored = results.get(id);
      if (!stored) {
        return yield* new ResultExpired({ id });
      }
      return stored.read();
    });

    const cancel = Effect.fnUntraced(function* (id: number) {
      const { state } = yield* lookup(id);
      if (state.status === "running") {
        state.fiber.interruptUnsafe(yield* Effect.fiberId);
      }
    });

    const release = Effect.fnUntraced(function* (id: number) {
      const entry = yield* lookup(id);
      if (entry.state.status === "running") {
        return yield* new ExecutionRunning({ id });
      }
      forget(id);
    });

    return {
      start,
      observe,
      makeConsumer,
      next: makeConsumer().next,
      result,
      cancel,
      release,
      shutdown,
      execution: (id: number) => Effect.map(lookup(id), (entry) => entry.execution),
      list: () => Effect.sync(() => Array.from(entries.values(), summary)),
      usage: () =>
        Effect.sync(() => ({
          running: entries.size - completed.size,
          records: entries.size,
          resultBytes,
          historyBytes: open.allocatedBytes(),
        })),
    };
  });
