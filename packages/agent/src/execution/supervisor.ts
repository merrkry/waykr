import { Cause, Clock, Data, Deferred, Effect, Exit, Iterable, Scope, Schema } from "effect";
import type { ExecutionSource } from "../diagnostics.js";
import type { Fiber } from "effect";
import { safeTrace, traceResult } from "./diagnostics.js";
import type { Trace } from "./diagnostics.js";
import { retainReply, AttachmentExpired } from "./attachments.js";
import type { Part } from "./attachments.js";
import { makePublications, PublicationExpired } from "./publications.js";
import type { PublicationRef, RetainedSource } from "./source.js";
import type { Lane } from "../resources.js";
import { executionLimits, makeResources } from "../resources.js";
import { CapacityExceeded, ReservedSlotBusy, makeAdmission } from "./admission.js";
import type { CapacityPressure, Slot } from "./admission.js";
import { readDisplay, waitForOutput } from "./consumer.js";
import type { Output, ReadOptions, Position } from "./consumer.js";
import { asInputError, invalid, Label } from "../input.js";
import { makeHistory } from "./history.js";
import type { History } from "./history.js";
import { storeResult, ResultTooLarge } from "./result.js";
import type { InvalidResult, Payload, StoredResult } from "./result.js";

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
  readonly isError?: boolean;
  readonly exit?: { exitCode: number } | { signal: string } | undefined;
  readonly output?: Output;
  readonly server?: string;
  readonly tool?: string;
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
  ...executionLimits,
  reservedSlotTimeoutMs: 2000,
  maxRecords: 1024,
  maxResultBytes: 8 * 1024 * 1024,
  resultBytes: 64 * 1024 * 1024,
  historyBytes: 64 * 1024 * 1024,
};

export type Limits = Partial<typeof defaults>;
type DeliveryError = InvalidResult | ResultTooLarge;
interface Lineage {
  readonly id: number;
  readonly parent: Lineage | undefined;
}

type State =
  | {
      status: "running";
      lineage: Lineage;
      cancelling: boolean;
      fiber: Fiber.Fiber<Payload, Error | Payload>;
      done: Deferred.Deferred<StoredResult, DeliveryError | SupervisorClosed>;
    }
  | { status: StoredResult["status"]; error?: DeliveryError };

export type Origin =
  | { parentId: number; slot?: never; source?: never }
  | { parentId?: never; slot?: Slot; source?: ExecutionSource | undefined };

type StartOptions = Origin & { lane?: Exclude<Lane, "reserved">; label?: string | undefined };

const validLabel = Schema.is(Label);

export interface ExecutionIdentity {
  readonly id: number;
  readonly parentId?: number;
  readonly label?: string;
}

interface Entry<B extends Execution> {
  readonly identity: ExecutionIdentity;
  readonly source: ExecutionSource | undefined;
  readonly started: number;
  // A bounded index for observations. Only parentId survives release of the creator.
  runningChildren?: Set<Entry<B>>;
  preview: string;
  execution: B;
  channels: Array<History>;
  reply?: ReturnType<typeof retainReply> | null;
  publications?: ReturnType<typeof makePublications>;
  state: State;
}

function outputKind(execution: Execution) {
  return {
    kind: execution.kind,
    ...(execution.server !== undefined &&
      execution.tool !== undefined && { server: execution.server, tool: execution.tool }),
    ...(execution.kind === "process" && {
      streams: execution.output?.stderr ? "separate" : "merged",
    }),
  };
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
  onTrace?: Trace,
) =>
  Effect.gen(function* () {
    const trace = onTrace && safeTrace(onTrace);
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
    const slots = makeAdmission(limits, onPressure);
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
      entry.runningChildren?.clear();
      entry.reply?.dispose();
      entry.publications?.dispose();
      dropResult(id);
      completed.delete(id);
      if (entry.identity.label !== undefined) {
        labels.delete(entry.identity.label);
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

    function releaseSlot(slot: Lane) {
      resources.release(slot);
      slots.release(slot);
    }

    function record({ execution, identity, state, source, started }: Entry<B>) {
      const { kind } = execution;
      if (!source?.diagnose || (kind !== "quickjs" && kind !== "process" && kind !== "mcp")) {
        return;
      }
      const { id, parentId } = identity;
      const fields = {
        ...source.origin,
        executionId: id,
        ...(parentId !== undefined && { parentId }),
      };
      if (state.status === "running") {
        source.diagnose({ ...fields, kind, type: "execution_start" });
      } else {
        source.diagnose({
          ...fields,
          kind,
          type: "execution_end",
          status: state.status,
          durationMs: performance.now() - started,
          ...(kind === "process" && execution.exit),
          ...(kind === "mcp" &&
            execution.isError !== undefined && { mcpIsError: execution.isError }),
          ...(state.error && { resultError: state.error._tag }),
        });
      }
    }

    function settle(entry: Entry<B>, exit: Exit.Exit<Payload, Error | Payload>, slot: Lane) {
      if (entry.state.status !== "running") {
        return;
      }
      const { done } = entry.state;
      const { parentId, id } = entry.identity;
      slots.stopWaiting(id);
      if (parentId !== undefined) {
        entries.get(parentId)?.runningChildren?.delete(entry);
      }
      // Closing a channel can immediately resume a waiting consumer. Publish
      // the terminal state and result before waking it.
      const closeChannels = () => {
        if (entry.state.status !== "running") {
          record(entry);
          trace?.({ type: "settled", id, kind: entry.execution.kind, status: entry.state.status });
        }
        releaseSlot(slot);
        for (const channel of entry.channels) {
          channel.end();
        }
      };
      if (!entries.has(id)) {
        closeChannels();
        Deferred.doneUnsafe(done, Effect.fail(new SupervisorClosed()));
        return;
      }
      completed.add(id);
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
      const release = resources.results.retain(stored.size, () => dropResult(id));
      results.set(id, { stored, release });
      resultBytes += stored.size;
      closeChannels();
      // Existing waiters receive this copy even if the registry evicts it before they resume.
      Deferred.doneUnsafe(done, Effect.succeed(stored));
    }

    // Keep the observer outside start so it cannot retain the preparation
    // closure and its input for the lifetime of a suspended execution.
    function onExit(entry: Entry<B>, slot: Lane, onSettled: Launch<B>["onSettled"]) {
      return (exit: Exit.Exit<Payload, Error | Payload>) => {
        try {
          onSettled?.();
        } catch (error) {
          exit = Exit.die(error);
        }
        settle(entry, exit, slot);
      };
    }

    const launch = Effect.fnUntraced(function* (
      preview: string,
      prepare: Prepare<B>,
      { label, parentId, slot: priority, lane = "maxQuickJS", source }: StartOptions,
    ) {
      if (closed()) {
        return yield* new SupervisorClosed();
      }
      const slot = priority === "reserved" ? "reserved" : lane;
      if (parentId !== undefined) {
        const parent = yield* lookup(parentId);
        if (parent.state.status !== "running" || parent.state.cancelling) {
          return yield* invalid(`Execution ${parentId} has already finished`);
        }
      }
      yield* slots.acquire(slot, parentId);
      // Cancellation may have raced a queued launch. Do not retain the parent
      // record while waiting, or allow a cancelled subtree to grow.
      const owner = parentId === undefined ? undefined : entries.get(parentId)?.state;
      if (parentId !== undefined && (owner?.status !== "running" || owner.cancelling)) {
        slots.release(slot);
        return yield* invalid("Parent execution stopped before launch");
      }
      // Do not wait on another session while holding a local slot.
      if (!resources.acquire(slot)) {
        slots.release(slot);
        return yield* slot === "reserved" ? new ReservedSlotBusy() : new CapacityExceeded();
      }
      if (closed()) {
        releaseSlot(slot);
        return yield* new SupervisorClosed();
      }
      if (nextId > lastId) {
        releaseSlot(slot);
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
        releaseSlot(slot);
        return yield* Effect.failCause(prepared.cause);
      }
      const { execution, run, onSettled } = prepared.value;
      const task = Effect.scoped(run);
      const fiber = yield* Effect.forkIn(
        slot === "reserved" ? Effect.timeout(task, limits.reservedSlotTimeoutMs) : task,
        workers,
      );
      if (closed()) {
        fiber.addObserver(() => {
          for (const channel of channels) {
            channel.dispose();
          }
          releaseSlot(slot);
          onSettled?.();
        });
        return yield* new SupervisorClosed();
      }
      // The reserved slot needs its own record when every normal job is live.
      const records = limits.maxRecords + Number(slots.reservedSlotInUse());
      while (entries.size >= records) {
        forget(Iterable.headUnsafe(completed));
      }
      const parent = parentId === undefined ? undefined : entries.get(parentId);
      const entry: Entry<B> = {
        identity: {
          id,
          ...(parentId !== undefined && { parentId }),
          ...(label !== undefined && { label }),
        },
        // A substring can keep the entire source program alive.
        preview: Array.from(preview.slice(0, 256)).join(""),
        execution,
        source: source ?? parent?.source,
        started: performance.now(),
        channels,
        state: {
          status: "running",
          fiber,
          done: Deferred.makeUnsafe(),
          cancelling: false,
          lineage: { id, parent: owner?.status === "running" ? owner.lineage : undefined },
        },
      };
      entries.set(id, entry);
      // A child can finish before addObserver returns.
      if (parent) {
        (parent.runningChildren ??= new Set()).add(entry);
      }
      if (label !== undefined) {
        labels.set(label, id);
      }
      record(entry);
      fiber.addObserver(onExit(entry, slot, onSettled));
      return id;
    });

    const start = Effect.fnUntraced(function* (
      preview: string,
      prepare: Prepare<B>,
      options: StartOptions = {},
    ) {
      const { label } = options;
      if (label === undefined) {
        return yield* launch(preview, prepare, options);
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
      return yield* launch(preview, prepare, options).pipe(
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

    const summary = (entry: Entry<B>) => ({
      ...entry.identity,
      ...outputKind(entry.execution),
      preview: entry.preview,
      status: entry.state.status,
      resultAvailable: results.has(entry.identity.id),
    });

    const publish = Effect.fnUntraced(function* (
      id: number,
      data: Uint8Array,
      format: "json" | "bytes",
      label?: string,
    ) {
      const entry = yield* lookup(id);
      if (entry.state.status !== "running") {
        return yield* invalid("Cannot publish after completion");
      }
      if (data.length > limits.maxResultBytes) {
        return yield* new ResultTooLarge({ limit: limits.maxResultBytes });
      }
      const publications = (entry.publications ??= makePublications(id, open));
      return yield* Effect.try({
        try: () => publications.publish(data, format, label),
        catch: asInputError,
      });
    });

    const publication = Effect.fnUntraced(function* (ref: PublicationRef) {
      const entry = yield* lookup(ref.id);
      const value = entry.publications?.get(ref.publication);
      if (!value) {
        return yield* new PublicationExpired({ id: ref.id, publication: ref.publication });
      }
      return { ref: value.ref, read: value.read };
    });

    const lookupPublication = Effect.fnUntraced(function* (id: number, label: string) {
      const entry = yield* lookup(id);
      const ref = entry.publications?.lookup(label);
      if (!ref) {
        return yield* invalid(
          `No retained publication named ${JSON.stringify(label)} on execution ${id}`,
        );
      }
      return ref;
    });

    function references(id: number, limit: number) {
      const entry = entries.get(id);
      const children = Array.from(Iterable.take(entry?.runningChildren ?? [], limit), (child) => ({
        id: child.identity.id,
        ...outputKind(child.execution),
      }));
      const publications = entry?.publications?.list(limit) ?? [];
      return {
        ...(children.length && { children }),
        ...(publications.length && { publications }),
        ...((entry?.publications?.size() ?? 0) > limit && { morePublications: true }),
        ...((entry?.runningChildren?.size ?? 0) > limit && { moreChildren: true }),
      };
    }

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
      if (entry.reply !== undefined) {
        return yield* invalid("Execution already has a reply");
      }
      entry.reply = yield* Effect.try({
        try: () =>
          retainReply(id, open, reply, parts, () => {
            entry.reply = null;
          }),
        catch: asInputError,
      });
    });

    const readRetained = Effect.fnUntraced(function* (
      ref: RetainedSource,
      offset: number,
      limit: number,
      caller?: number,
    ) {
      let page;
      if (ref.type === "publication") {
        const stored = yield* publication(ref);
        page = yield* Effect.try({ try: () => stored.read(offset, limit), catch: asInputError });
      } else {
        const { reply: group } = yield* lookup(ref.id);
        if (!group) {
          return yield* new AttachmentExpired({ id: ref.id });
        }
        page = yield* Effect.try({
          try: () => group.read(ref, offset, limit),
          catch: asInputError,
        });
      }
      if (caller !== undefined && page.data.length) {
        trace?.({ type: "read", id: ref.id, caller, source: ref.type, bytes: page.data.length });
      }
      return page;
    });

    const content = Effect.fnUntraced(function* (
      id: number,
      offset: Position,
      { waitMs, maxBytes = 65_536 }: ReadOptions = {},
    ) {
      if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 0)) {
        return yield* new Cause.IllegalArgumentError("Invalid content wait");
      }
      const deadline = waitMs === undefined ? undefined : (yield* Clock.currentTimeMillis) + waitMs;
      for (;;) {
        const entry = yield* lookup(id);
        if (entry.reply === null) {
          return yield* new AttachmentExpired({ id });
        }
        const output = entry.reply?.output ?? entry.execution.output;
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
      let stored: StoredResult;
      if (state.status === "running") {
        if (caller !== undefined) {
          trace?.({ type: "waiting", id, caller });
        }
        stored = yield* Deferred.await(state.done);
      } else {
        if (state.error) {
          return yield* state.error;
        }
        const retained = results.get(id);
        if (!retained) {
          return yield* new ResultExpired({ id });
        }
        stored = retained.stored;
      }
      return trace && caller !== undefined
        ? traceResult(trace, stored, id, caller, state.status === "running")
        : stored;
    });

    const cancel = Effect.fnUntraced(function* (
      id: number,
      { recursive = false }: { recursive?: boolean } = {},
    ) {
      const root = yield* lookup(id);
      const caller = yield* Effect.fiberId;
      const targets = [];
      for (const entry of recursive ? entries.values() : [root]) {
        const { state } = entry;
        if (state.status !== "running") {
          continue;
        }
        for (let node: Lineage | undefined = state.lineage; node; node = node.parent) {
          if (node.id === id) {
            state.cancelling = true;
            targets.push(state);
            break;
          }
        }
      }
      // Mark the entire subtree before interrupting any fiber can free a slot.
      for (const state of targets) {
        slots.stopWaiting(state.lineage.id);
        state.fiber.interruptUnsafe(caller);
      }
      return targets.length > 0;
    });

    const release = Effect.fnUntraced(function* (id: number) {
      const entry = yield* lookup(id);
      if (entry.state.status === "running") {
        return yield* new ExecutionRunning({ id });
      }
      forget(id);
    });

    return {
      trace,
      start,
      lookupLabel,
      reservedSlotTimeoutMs: limits.reservedSlotTimeoutMs,
      // Take one synchronous snapshot so disposal cannot race the output reads.
      inspect<A>(
        watch: ReadonlySet<number>,
        project: (entry: {
          identity: ExecutionIdentity;
          preview: string;
          execution: B;
          status: State["status"];
          toolCallId: string | undefined;
        }) => A,
      ) {
        const view: Array<A> = [];
        for (const entry of entries.values()) {
          const { identity, preview, execution, state } = entry;
          const toolCallId =
            identity.parentId === undefined ? entry.source?.origin.toolCallId : undefined;
          if (state.status === "running" || watch.has(identity.id)) {
            view.push(project({ identity, preview, execution, status: state.status, toolCallId }));
          }
        }
        return view;
      },
      observe,
      references,
      publish,
      publication,
      lookupPublication,
      publications: (id: number, after: number) =>
        Effect.map(lookup(id), (entry) => entry.publications?.list(128, after) ?? []),
      status: (id: number) => Effect.map(lookup(id), summary),
      content,
      retain,
      readRetained,
      storedResult,
      result: (id: number, caller?: number) =>
        Effect.map(storedResult(id, caller), (stored) => stored.read()),
      cancel,
      release,
      shutdown,
      execution: (id: number) => Effect.map(lookup(id), (entry) => entry.execution),
      children: (id: number) =>
        Effect.sync(() =>
          Array.from(
            Iterable.filter(entries.values(), (entry) => entry.identity.parentId === id),
            summary,
          ),
        ),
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
