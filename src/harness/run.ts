import { randomUUID } from "node:crypto";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { Data, Effect, Predicate } from "effect";
import type { SessionStore } from "../session/store.js";
import type {
  Outcome,
  RequestRecord,
  RequestStart,
  RequestSpec,
  RunResult,
  RunStart,
  RunStats,
} from "../session/runs.js";

export class StorageError extends Data.TaggedError("StorageError")<{ cause: unknown }> {
  override get message() {
    return "Failed to write agent history: " + String(this.cause);
  }
}

export function persist<A, E>(write: Effect.Effect<A, E>) {
  return Effect.runPromise(Effect.mapError(write, (cause) => new StorageError({ cause })));
}

// Stop waiting even when a consumer or provider ignores cancellation. A late resolution
// cannot publish a message, start a tool or change the next request's counters.
export async function interruptible<A>(work: Promise<A>, signal: AbortSignal) {
  const stop = Promise.withResolvers<never>();
  const abort = () => stop.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) {
    abort();
  }
  try {
    return await Promise.race([work, stop.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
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

export function trackRun(
  session: { id: string; sequence: number },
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
          await interruptible(result, signal);
        }
      } catch {
        onEvent = undefined;
      }
    });
    return pending;
  }
  return {
    sessionId,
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
