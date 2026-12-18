import { randomUUID } from "node:crypto";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { Data, Effect, Predicate } from "effect";
import type { SessionStore } from "../session/store.js";
import type {
  Outcome,
  RequestRecord,
  RequestStart,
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

export interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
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
/** Listeners run synchronously. A throw or a returned promise detaches the listener. */
export type Listener = (event: RunEvent) => undefined;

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
  listeners: Set<Listener>,
  timeoutMs?: number,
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

  // Synchronous delivery in emission order. Never queue a second transcript
  // for a client. Detach failed listeners without interrupting the run.
  function emit(progress: Progress) {
    if (progress.type === "tool_start") {
      toolCalls++;
    }
    for (const listener of listeners) {
      try {
        const result: unknown = listener(structuredClone({ ...progress, runId, sessionId }));
        if (Predicate.isPromise(result)) {
          listeners.delete(listener);
          void result.catch(() => {});
        }
      } catch {
        listeners.delete(listener);
      }
    }
  }
  return {
    emit,
    async begin() {
      await persist(store.runs.start(start));
      emit({ type: "run_start", start });
    },
    compacted() {
      compactions++;
    },
    request(attempt: number, maxTokens?: number) {
      const request: RequestStart = {
        runId,
        index: ++requests,
        startedAt: Date.now(),
        attempt,
        purpose: maxTokens === undefined ? "conversation" : "summary",
        ...(maxTokens !== undefined && { maxTokens }),
      };
      if (attempt > 1) {
        retries++;
      }
      emit({ type: "request_start", request });
      return request;
    },
    async record(request: RequestRecord) {
      if (request.usage) {
        addUsage(usage, request.usage);
      }
      await persist(store.runs.record(request));
      emit({ type: "request_end", request });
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
      emit({ type: "run_end", reason: outcome.reason, stats });
      return { ...start, ...stats, ...outcome };
    },
  };
}
export type Run = ReturnType<typeof trackRun>;
