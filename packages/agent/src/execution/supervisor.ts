import { Cause, Clock, Data, Deferred, Effect, Exit, Iterable, Scope, Schema } from "effect";
import type { Fiber } from "effect";
import { makeAttachments, AttachmentExpired } from "./attachments.js";
import type { Part } from "./attachments.js";
import type { RetainedSource } from "./source.js";
import { makeResources } from "../resources.js";
import { CapacityExceeded, ReservedSlotBusy, makeAdmission } from "./admission.js";
import type { Admission, CapacityPressure } from "./admission.js";
import { readContent, readDisplay, waitForOutput } from "./consumer.js";
import type { Output, ReadOptions, Position } from "./consumer.js";
import { asInputError, invalid, Label } from "../input.js";
import { makeHistory } from "./history.js";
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
  reservedSlotTimeoutMs: 2000,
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

export interface Identity {
  label?: string;
  toolCallId?: string | undefined;
}

const validLabel = Schema.is(Label);

interface Entry<B extends Execution> extends Identity {
  id: number;
  preview: string;
  execution: B;
  channels: Array<History>;
  attachments?: ReturnType<typeof makeAttachments>;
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
  resources = makeResources(),
) =>
  Effect.gen(function* () {
    const limits = { ...defaults, ...options };
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`Invalid ${name}`);
      }
    }

    limits.historyBytes = Math.min(limits.historyBytes, resources.history.limit);
    limits.resultBytes = Math.min(limits.resultBytes, resources.results.limit);
    const scope = yield* Scope.fork(yield* Effect.scope);
    const open = makeHistory(limits.historyBytes, resources.history);
    const entries = new Map<number, Entry<B>>();
    // null reserves a name while a child waits for a slot. Only forget() frees
    // an admitted name, even if its result has already expired.
    const labels = new Map<string, number | null>();
    // Both queues are ordered by completion. Looking up a result never extends its lifetime.
    const completed = new Set<number>();
    const results = new Map<number, { stored: StoredResult; release: () => void }>();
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
      const retained = results.get(id);
      if (retained) {
        retained.release();
        resultBytes -= retained.stored.size;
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
      entry.attachments?.dispose();
      dropResult(id);
      completed.delete(id);
      if (entry.label !== undefined) {
        labels.delete(entry.label);
      }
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

    function releaseSlot(mode: Admission) {
      resources.release(mode === "reserved");
      slots.release(mode);
    }

    function settle(entry: Entry<B>, exit: Exit.Exit<Payload, Error | Payload>, mode: Admission) {
      if (entry.state.status !== "running") {
        return;
      }
      const { done } = entry.state;
      // Closing a channel can immediately resume a waiting consumer. Publish
      // the terminal state and result before waking it.
      const closeChannels = () => {
        releaseSlot(mode);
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
      const release = resources.results.retain(stored.size, () => dropResult(entry.id));
      results.set(entry.id, { stored, release });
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

    const launch = Effect.fnUntraced(function* (
      preview: string,
      prepare: Prepare<B>,
      mode: Admission,
      { label, toolCallId }: Identity,
    ) {
      if (closed()) {
        return yield* new SupervisorClosed();
      }
      yield* slots.acquire(mode);
      // Do not wait on another session while holding a local slot.
      if (!resources.acquire(mode === "reserved")) {
        slots.release(mode);
        return yield* mode === "reserved" ? new ReservedSlotBusy() : new CapacityExceeded();
      }
      if (closed()) {
        releaseSlot(mode);
        return yield* new SupervisorClosed();
      }
      if (nextId > lastId) {
        releaseSlot(mode);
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
        releaseSlot(mode);
        return yield* Effect.failCause(prepared.cause);
      }
      const { execution, run, onSettled } = prepared.value;
      const task = Effect.scoped(run);
      const fiber = yield* Effect.forkIn(
        mode === "reserved" ? Effect.timeout(task, limits.reservedSlotTimeoutMs) : task,
        workers,
      );
      if (closed()) {
        fiber.addObserver(() => {
          for (const channel of channels) {
            channel.dispose();
          }
          releaseSlot(mode);
          onSettled?.();
        });
        return yield* new SupervisorClosed();
      }
      // The reserved slot needs its own record when every normal job is live.
      const records = limits.maxRecords + Number(slots.reservedSlotInUse());
      while (entries.size >= records) {
        forget(Iterable.headUnsafe(completed));
      }
      const entry: Entry<B> = {
        id,
        // A substring can keep the entire source program alive.
        preview: Array.from(preview.slice(0, 256)).join(""),
        ...(label !== undefined && { label }),
        execution,
        toolCallId,
        channels,
        state: { status: "running", fiber, done: Deferred.makeUnsafe() },
      };
      entries.set(id, entry);
      if (label !== undefined) {
        labels.set(label, id);
      }
      fiber.addObserver(onExit(entry, mode, onSettled));
      return id;
    });

    const start = Effect.fnUntraced(function* (
      preview: string,
      prepare: Prepare<B>,
      mode: Admission = "normal",
      identity: Identity = {},
    ) {
      const { label } = identity;
      if (label === undefined) {
        return yield* launch(preview, prepare, mode, identity);
      }
      if (!validLabel(label)) {
        return yield* invalid("Expected a nonblank label of at most 256 characters");
      }
      const owner = labels.get(label);
      if (owner !== undefined) {
        const existing = owner === null ? "a queued launch" : `execution ${owner}`;
        return yield* invalid(`Label ${JSON.stringify(label)} is already in use by ${existing}`);
      }
      labels.set(label, null);
      return yield* launch(preview, prepare, mode, identity).pipe(
        Effect.onError(() => Effect.sync(() => labels.delete(label))),
      );
    }, Effect.uninterruptible);

    const lookupLabel = Effect.fnUntraced(function* (label: string) {
      const id = labels.get(label);
      if (id === undefined) {
        return yield* invalid(`Unknown execution label ${JSON.stringify(label)}`);
      }
      if (id === null) {
        return yield* invalid(`Execution ${JSON.stringify(label)} is still queued`);
      }
      return id;
    });

    const summary = ({ id, label, preview, execution, state }: Entry<B>) => ({
      id,
      ...(label !== undefined && { label }),
      preview,
      kind: execution.kind,
      ...(execution.kind === "process" && {
        streams: execution.output?.stderr ? "separate" : "merged",
      }),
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

    const retain = Effect.fnUntraced(function* (
      id: number,
      reply: Uint8Array,
      parts: Iterable<Part>,
    ) {
      const entry = yield* lookup(id);
      const attachments = (entry.attachments ??= makeAttachments(id, open, limits.historyBytes));
      return yield* Effect.try({
        try: () => attachments.retain(reply, parts),
        catch: asInputError,
      });
    });

    const attachments = Effect.fnUntraced(function* (id: number, attachment: number) {
      const entry = yield* lookup(id);
      const group = entry.attachments?.get(attachment);
      if (!group) {
        return yield* new AttachmentExpired({ id, attachment });
      }
      return group;
    });

    const readAttachment = Effect.fnUntraced(function* (
      ref: RetainedSource,
      offset: number,
      limit: number,
    ) {
      const group = yield* attachments(ref.id, ref.attachment);
      return yield* Effect.try({
        try: () => group.read(ref, offset, limit),
        catch: asInputError,
      });
    });

    const content = Effect.fnUntraced(function* (
      id: number,
      offset: Position,
      { waitMs, maxBytes = 65_536 }: ReadOptions = {},
      attachment?: number,
    ) {
      if (attachment !== undefined) {
        if (typeof offset !== "number") {
          return yield* invalid("Invalid attachment cursor");
        }
        const group = yield* attachments(id, attachment);
        return yield* Effect.try({
          try: () => readContent(group.output, offset, maxBytes),
          catch: asInputError,
        });
      }
      if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 0)) {
        return yield* new Cause.IllegalArgumentError("Invalid content wait");
      }
      const deadline = waitMs === undefined ? undefined : (yield* Clock.currentTimeMillis) + waitMs;
      for (;;) {
        const entry = yield* lookup(id);
        const { output } = entry.execution;
        const changed = output && waitForOutput(output);
        const page = output
          ? yield* Effect.try({
              try: () => readDisplay(output, offset, maxBytes),
              catch: asInputError,
            })
          : { parts: [], next: 0, omittedBytes: 0, eof: entry.state.status !== "running" };
        if (
          page.parts.length ||
          page.omittedBytes ||
          page.eof ||
          entry.state.status !== "running"
        ) {
          return page;
        }
        // A character may span several writes. Keep one deadline across all of them.
        const ready = changed ?? Effect.ignore(Deferred.await(entry.state.done));
        if (deadline === undefined) {
          yield* ready;
        } else {
          const remaining = deadline - (yield* Clock.currentTimeMillis);
          if (remaining <= 0) {
            return page;
          }
          yield* Effect.timeoutOption(ready, remaining);
        }
      }
    });

    const storedResult = Effect.fnUntraced(function* (id: number, caller?: number) {
      if (id === caller) {
        return yield* invalid(`A script cannot wait for its own result (execution ${id})`);
      }
      const { state } = yield* lookup(id);
      if (state.status === "running") {
        return yield* Deferred.await(state.done);
      }
      if (state.error) {
        return yield* state.error;
      }
      const retained = results.get(id);
      if (!retained) {
        return yield* new ResultExpired({ id });
      }
      return retained.stored;
    });

    const cancel = Effect.fnUntraced(function* (id: number) {
      const { state } = yield* lookup(id);
      if (state.status === "running") {
        state.fiber.interruptUnsafe(yield* Effect.fiberId);
        return true;
      }
      return false;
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
      lookupLabel,
      reservedSlotTimeoutMs: limits.reservedSlotTimeoutMs,
      // Take one synchronous snapshot so disposal cannot race the output reads.
      inspect<A>(
        watch: ReadonlySet<number>,
        project: (entry: {
          id: number;
          preview: string;
          label: string | undefined;
          execution: B;
          status: State["status"];
          toolCallId: string | undefined;
        }) => A,
      ) {
        const view: Array<A> = [];
        for (const { id, label, preview, execution, state, toolCallId } of entries.values()) {
          if (state.status === "running" || watch.has(id)) {
            view.push(project({ id, label, preview, execution, status: state.status, toolCallId }));
          }
        }
        return view;
      },
      observe,
      status: (id: number) => Effect.map(lookup(id), summary),
      content,
      retain,
      readAttachment,
      storedResult,
      result: (id: number, caller?: number) =>
        Effect.map(storedResult(id, caller), (stored) => stored.read()),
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
