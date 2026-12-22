import { randomUUID } from "node:crypto";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { Api, Model, Usage, UserMessage } from "@earendil-works/pi-ai";
import { SessionError } from "@waykr/client/contract";
import type {
  Outcome,
  Progress,
  RequestRecord,
  RequestSpec,
  RequestStart,
  RunOptions,
  RunResult,
  RunStart,
  SubmitOptions,
} from "@waykr/client/contract";
import { Data, Effect, Predicate } from "effect";
import { makeSubmissions, snapshot } from "./submission.js";
import type { Insertion } from "./submission.js";
import type { Session, SessionStore } from "../session/store.js";
import { interruptBatch } from "../session/messages.js";
import { agentMessageId, userMessage } from "../session/transcript.js";

class StorageError extends Data.TaggedError("StorageError")<{ cause: unknown }> {
  override get message() {
    return "Failed to write agent history: " + String(this.cause);
  }
}

export function persist<A, E>(write: Effect.Effect<A, E>) {
  return Effect.runPromise(Effect.mapError(write, (cause) => new StorageError({ cause })));
}

function addUsage(total: Usage, usage: Usage) {
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    total[key] += usage[key];
    total.cost[key] += usage.cost[key];
  }
  for (const key of ["reasoning", "imageOutput", "cacheWrite1h"] as const) {
    if (usage[key] !== undefined) {
      total[key] = (total[key] ?? 0) + usage[key];
    }
  }
  total.totalTokens += usage.totalTokens;
  total.cost.total += usage.cost.total;
  total.cost.totalFromProvider =
    (total.cost.totalFromProvider ?? true) && !!usage.cost.totalFromProvider;
}

function trackRun(
  session: Session,
  model: Model<Api>,
  store: SessionStore,
  signal: AbortSignal,
  { timeoutMs, onEvent }: RunOptions,
  submissions: ReturnType<typeof makeSubmissions>,
) {
  const runId = randomUUID();
  const sessionId = session.id;
  const start: RunStart = {
    runId,
    sessionId,
    provider: model.provider,
    model: model.id,
    startedAt: Date.now(),
    afterSequence: session.sequence,
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const steering: Array<UserMessage> = [];
  let steeringTokens = 0;
  let requests = 0;
  let retries = 0;
  let toolCalls = 0;
  let compactions = 0;

  // Producers await delivery, so only concurrent calls in one tool batch can queue.
  const observation = new AbortController();
  const delivery = AbortSignal.any([signal, observation.signal]);
  let pending = Promise.resolve();
  function emit(progress: Progress) {
    if (!onEvent) {
      return;
    }
    pending = pending.then(async () => {
      if (!onEvent) {
        return;
      }
      try {
        const result = onEvent(structuredClone({ ...progress, runId, sessionId }));
        if (Predicate.isPromise(result)) {
          await Effect.runPromise(
            Effect.tryPromise(() => result),
            { signal: delivery },
          );
        }
      } catch {
        onEvent = undefined;
      }
    });
    return pending;
  }
  async function insert(message: UserMessage, insertion?: Insertion) {
    const messageId = await persist(session.appendPrompt(message, runId, insertion?.key));
    insertion?.accept({ messageId, runId });
    await emit(userMessage(messageId, message.content));
  }
  return {
    sessionId,
    runId,
    signal,
    stopObserving() {
      onEvent = undefined;
      observation.abort();
    },
    insert,
    steer(content: string) {
      const cost = 1 + estimateTextTokens(content);
      if (steeringTokens + cost > model.contextWindow) {
        throw new RangeError("Pending steering messages exceed the context window");
      }
      steeringTokens += cost;
      steering.push({ role: "user", content, timestamp: Date.now() });
    },
    hasSteering: () => steering.length > 0 || submissions.hasSteering(),
    async flushSteering() {
      steeringTokens = 0;
      for (const message of steering.splice(0)) {
        await insert(message);
      }
      await submissions.insertSteering(signal, insert);
    },
    emit,
    textDelta(text: string) {
      // Input received during generation waits for the next turn. The
      // successful reply is the next event written by this session's owner.
      return emit({ type: "text_delta", messageId: agentMessageId(session.sequence + 1), text });
    },
    toolStarted(id: string, name: string) {
      toolCalls++;
      return emit({ type: "tool_start", id, name });
    },
    async begin() {
      await persist(store.runs.start(start));
      await emit({ type: "run_start", start });
    },
    compacted(sequence: number) {
      compactions++;
      return emit({ type: "compaction", id: String(sequence) });
    },
    async request(spec: RequestSpec) {
      const request: RequestStart = {
        runId,
        index: ++requests,
        startedAt: Date.now(),
        ...spec,
      };
      if (spec.attempt > 1) {
        retries++;
      }
      await emit({ type: "request_start", request });
      return request;
    },
    async record(request: RequestRecord) {
      if (request.usage) {
        addUsage(usage, request.usage);
      }
      await persist(store.runs.record(request));
      await emit({ type: "request_end", request });
    },
    async finish(outcome: Outcome): Promise<RunResult> {
      const stats = {
        endedAt: Date.now(),
        throughSequence: session.sequence,
        requests,
        retries,
        toolCalls,
        compactions,
        usage,
      };
      await persist(store.runs.finish({ ...start, ...stats, reason: outcome.reason }));
      await emit({ type: "run_end", reason: outcome.reason, stats });
      return { ...start, ...stats, ...outcome };
    },
  };
}
export type Run = ReturnType<typeof trackRun>;

export const makeRunControl = Effect.fnUntraced(function* (
  session: Session,
  getModel: () => Model<Api>,
  store: SessionStore,
  loop: (run: Run) => Promise<Outcome>,
  wake: () => void,
) {
  let active:
    | {
        run: Run;
        abort: () => void;
        done: Promise<RunResult>;
        accepting: boolean;
        detach: () => void;
      }
    | undefined;
  let exclusive: Promise<void> | undefined;
  let closed = false;
  let onIdle: (() => void) | undefined;
  const submissions = makeSubmissions(
    (key) => persist(session.findPrompt(key)),
    () => closed || !!active || !!exclusive,
    start,
    () => {
      onIdle?.();
      onIdle = undefined;
    },
    wake,
  );
  function abort(runId?: string) {
    if (runId === undefined) {
      submissions.cancel();
    }
    if (runId === undefined || active?.run.runId === runId) {
      active?.abort();
    }
  }
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      abort();
      try {
        await active?.done;
        await exclusive;
      } finally {
        session.context.entries.length = 0;
        delete session.context.compaction;
        delete session.context.handoff;
      }
    }),
  );
  async function start(
    content: UserMessage["content"],
    settings: RunOptions,
    insertion?: Insertion,
  ): Promise<RunResult> {
    const { timeoutMs } = settings;
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
    ) {
      throw new RangeError("timeoutMs must fit a nonnegative timer interval");
    }
    const controller = new AbortController();
    const { signal } = controller;
    // The caller can give up control while the run and its deadline stay live.
    const external = settings.signal;
    const cancel = () => controller.abort(external?.reason);
    if (external?.aborted) {
      cancel();
    } else {
      external?.addEventListener("abort", cancel, { once: true });
    }
    const timeout = new Error("Run timed out");
    const expire = () => controller.abort(timeout);
    if (timeoutMs === 0) {
      expire();
    }
    const timer = timeoutMs ? setTimeout(expire, timeoutMs) : undefined;
    const run = trackRun(session, getModel(), store, signal, settings, submissions);
    function detach() {
      external?.removeEventListener("abort", cancel);
      run.stopObserving();
    }
    async function drive() {
      if (insertion) {
        signal.addEventListener("abort", insertion.cancel, { once: true });
      }
      try {
        await run.begin();
      } finally {
        // Once the write starts, its commit determines whether the prompt
        // was accepted even if cancellation arrives before the write returns.
        if (insertion) {
          signal.removeEventListener("abort", insertion.cancel);
        }
      }
      let outcome: Outcome;
      try {
        if (!signal.aborted) {
          await run.insert({ role: "user", timestamp: Date.now(), content }, insertion);
        }
        outcome = signal.aborted ? { reason: "aborted" } : await loop(run);
        if (signal.reason === timeout) {
          outcome = { reason: "timeout" };
        }
      } catch (error) {
        if (!Predicate.isTagged(error, "StorageError")) {
          throw error;
        }
        outcome = { reason: "storage_error", error: String(error) };
      } finally {
        interruptBatch(session.context);
      }
      if (active) {
        active.accepting = false;
      }
      return run.finish(outcome);
    }
    const done = drive().finally(() => {
      clearTimeout(timer);
      detach();
      active = undefined;
      submissions.pump();
    });
    active = { run, abort: () => controller.abort(), done, accepting: true, detach };
    return done;
  }
  return {
    currentRun: () => active && { runId: active.run.runId, done: active.done },
    async withExclusive<A>(
      this: void,
      action: (isClosed: () => boolean) => Promise<A>,
    ): Promise<A> {
      if (closed) {
        throw new Error("Harness closed");
      }
      if (active || exclusive || submissions.hasPending()) {
        throw new SessionError({ code: "runActive" });
      }
      const done = Promise.withResolvers<void>();
      exclusive = done.promise;
      try {
        return await action(() => closed);
      } finally {
        exclusive = undefined;
        done.resolve();
        submissions.pump();
      }
    },
    detach(this: void, idle: () => void) {
      active?.detach();
      submissions.detach();
      onIdle = idle;
      submissions.pump();
    },
    attach(this: void) {
      onIdle = undefined;
    },
    async run(
      this: void,
      input: UserMessage["content"],
      settings: RunOptions = {},
    ): Promise<RunResult> {
      if (closed || active || exclusive || submissions.hasPending()) {
        throw closed ? new Error("Harness closed") : new SessionError({ code: "runActive" });
      }
      return start(snapshot(input), settings);
    },
    submit(this: void, input: UserMessage["content"], settings?: SubmitOptions) {
      return closed
        ? Promise.reject(new Error("Harness closed"))
        : submissions.submit(input, settings);
    },
    abort,
    steer(this: void, content: string) {
      if (!active?.accepting || active.run.signal.aborted) {
        throw new SessionError({ code: "noActiveRun" });
      }
      active.run.steer(content);
      wake();
    },
  };
});
