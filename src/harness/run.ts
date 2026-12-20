import { randomUUID } from "node:crypto";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { Api, Model, Usage, UserMessage } from "@earendil-works/pi-ai";
import { Data, Effect, Predicate } from "effect";
import type { Session, SessionStore } from "../session/store.js";
import type {
  Outcome,
  RequestRecord,
  RequestStart,
  RequestSpec,
  RunResult,
  RunStart,
  RunStats,
} from "../session/runs.js";

class StorageError extends Data.TaggedError("StorageError")<{ cause: unknown }> {
  override get message() {
    return "Failed to write agent history: " + String(this.cause);
  }
}

export function persist<A, E>(write: Effect.Effect<A, E>) {
  return Effect.runPromise(Effect.mapError(write, (cause) => new StorageError({ cause })));
}

export interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Events are delivered in order. A failure detaches this callback.
   * Cancellation stops waiting for it. The run result is authoritative. */
  onEvent?: (event: RunEvent) => void | Promise<void>;
}

type Progress =
  | { type: "run_start"; start: RunStart }
  | { type: "text_delta"; text: string }
  | { type: "tool_start"; id: string }
  | { type: "tool_end"; id: string; isError: boolean; executionId?: number }
  | { type: "request_start"; request: RequestStart }
  | { type: "request_end"; request: RequestRecord }
  | { type: "run_end"; reason: Outcome["reason"]; stats: RunStats };

export type RunEvent = Progress & { runId: string; sessionId: string };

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
            { signal },
          );
        }
      } catch {
        onEvent = undefined;
      }
    });
    return pending;
  }
  return {
    sessionId,
    signal,
    steer(content: string) {
      const cost = 1 + estimateTextTokens(content);
      if (steeringTokens + cost > model.contextWindow) {
        throw new RangeError("Pending steering messages exceed the context window");
      }
      steeringTokens += cost;
      steering.push({ role: "user", content, timestamp: Date.now() });
    },
    hasSteering: () => steering.length > 0,
    takeSteering() {
      steeringTokens = 0;
      return steering.splice(0);
    },
    emit,
    toolStarted(id: string) {
      toolCalls++;
      return emit({ type: "tool_start", id });
    },
    async begin() {
      await persist(store.runs.start(start));
      await emit({ type: "run_start", start });
    },
    compacted() {
      compactions++;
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
  model: Model<Api>,
  store: SessionStore,
  loop: (input: UserMessage["content"], run: Run) => Promise<Outcome>,
  wake: () => void,
) {
  let active:
    | { run: Run; abort: () => void; done: Promise<RunResult>; accepting: boolean }
    | undefined;
  let closed = false;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      active?.abort();
      try {
        await active?.done;
      } finally {
        session.context.entries.length = 0;
        delete session.context.compaction;
      }
    }),
  );
  return {
    run(this: void, input: UserMessage["content"], settings: RunOptions = {}): Promise<RunResult> {
      if (closed || active) {
        return Promise.reject<RunResult>(
          new Error(closed ? "Harness closed" : "Run already active"),
        );
      }
      const { timeoutMs } = settings;
      if (
        timeoutMs !== undefined &&
        (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
      ) {
        return Promise.reject(new RangeError("timeoutMs must fit a nonnegative timer interval"));
      }
      // Take ownership before the first asynchronous write. Only a plain text
      // block has the same meaning as a string.
      const content =
        typeof input === "string"
          ? input
          : input.length === 1 && input[0]?.type === "text" && input[0].textSignature === undefined
            ? input[0].text
            : structuredClone(input);
      const controller = new AbortController();
      const signal = settings.signal
        ? AbortSignal.any([controller.signal, settings.signal])
        : controller.signal;
      const timeout = new Error("Run timed out");
      const expire = () => controller.abort(timeout);
      if (timeoutMs === 0) {
        expire();
      }
      const timer = timeoutMs ? setTimeout(expire, timeoutMs) : undefined;
      const run = trackRun(session, model, store, signal, settings);
      async function drive() {
        await run.begin();
        let outcome: Outcome;
        try {
          outcome = signal.aborted ? { reason: "aborted" } : await loop(content, run);
          if (signal.reason === timeout) {
            outcome = { reason: "timeout" };
          }
        } catch (error) {
          if (!Predicate.isTagged(error, "StorageError")) {
            throw error;
          }
          outcome = { reason: "storage_error", error: String(error) };
        }
        if (active) {
          active.accepting = false;
        }
        return run.finish(outcome);
      }
      const done = drive().finally(() => {
        clearTimeout(timer);
        active = undefined;
      });
      active = { run, abort: () => controller.abort(), done, accepting: true };
      return done;
    },
    abort: () => active?.abort(),
    steer(this: void, content: string) {
      if (!active?.accepting || active.run.signal.aborted) {
        throw new Error("No active run");
      }
      active.run.steer(content);
      wake();
    },
  };
});
