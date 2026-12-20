import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Models,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { identity } from "effect/Function";
import type { Run } from "./run.js";
import type { makeCacheStats } from "./cache.js";
import type { RequestSpec } from "../session/runs.js";

export interface Provider {
  model: Model<Api>;
  models: Pick<Models, "streamSimple">;
  inference?: Pick<
    SimpleStreamOptions,
    "apiKey" | "fetch" | "reasoning" | "temperature" | "cacheRetention"
  >;
}

export type Generate = (
  context: TranscriptContext,
  spec: RequestSpec,
) => Promise<{ reply: AssistantMessage; streamed: boolean }>;

export function makeGenerate(
  provider: Provider,
  cache: ReturnType<typeof makeCacheStats>,
  run: Run,
): Generate {
  const { model } = provider;
  const { signal } = run;
  return async (context, spec) => {
    signal.throwIfAborted();
    const start = await run.request(spec);
    let reply: AssistantMessage | undefined;
    let httpResponses = 0;
    let lastHttpStatus: number | undefined;
    const onResponse: NonNullable<SimpleStreamOptions["onResponse"]> = ({ status }) => {
      httpResponses++;
      lastHttpStatus = status;
    };
    try {
      // Give Pi a signal scoped to this request. Interrupting the wait also
      // releases the run when the provider ignores cancellation.
      const response = await Effect.runPromise(
        Effect.tryPromise({
          try: (requestSignal) => send(context, requestSignal, spec, onResponse),
          catch: identity,
        }),
        { signal },
      );
      reply = response.reply;
      return response;
    } finally {
      await run.record({
        ...start,
        endedAt: Date.now(),
        httpResponses,
        ...(lastHttpStatus !== undefined && { lastHttpStatus }),
        stopReason: reply?.stopReason ?? (signal.aborted ? "aborted" : "error"),
        ...(reply && { usage: reply.usage, responseModel: reply.responseModel ?? reply.model }),
      });
    }
  };

  async function send(
    context: TranscriptContext,
    requestSignal: AbortSignal,
    spec: RequestSpec,
    onResponse: NonNullable<SimpleStreamOptions["onResponse"]>,
  ) {
    signal.throwIfAborted();
    const options = {
      ...provider.inference,
      // Pi uses this to set the required x-opencode-session routing header.
      ...(model.provider === "opencode-go" && { sessionId: run.sessionId }),
      signal: requestSignal,
      onResponse,
      ...(spec.purpose === "summary" && { maxTokens: spec.maxTokens }),
    };
    const ttlMs = getPromptCacheTtlMs(model, options);
    const startedAt = Date.now();
    const stream = provider.models.streamSimple(model, context, options);
    let streamed = false;
    // Awaiting just result() leaves every delta in Pi's queue.
    for await (const event of stream) {
      // A late event must not reach the consumer or update the next run's counters.
      signal.throwIfAborted();
      if (
        spec.purpose === "conversation" &&
        event.type !== "start" &&
        event.type !== "done" &&
        event.type !== "error"
      ) {
        streamed = true;
        if (event.type === "text_delta") {
          await run.emit({ type: "text_delta", text: event.delta });
          signal.throwIfAborted();
        }
      }
      if (event.type === "done" || event.type === "error") {
        const reply = event.type === "done" ? event.message : event.error;
        cache.record(reply, startedAt, ttlMs);
        return { reply, streamed };
      }
    }
    throw new Error("Provider stream ended without a final response");
  }
}
