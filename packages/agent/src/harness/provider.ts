import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { RequestSpec, RequestStart } from "@waykr/client/contract";
import { Effect, Predicate } from "effect";
import { identity } from "effect/Function";
import type { Run } from "./run.js";
import type { makeCacheStats, Prefix } from "./cache.js";
import { requestOptions } from "../providers.js";
import type { Provider } from "../providers.js";

export type Generate = (
  context: TranscriptContext,
  spec: RequestSpec,
  prefix: Prefix,
) => Promise<{ reply: AssistantMessage; streamed: boolean }>;

export function makeGenerate(
  provider: Provider,
  cache: ReturnType<typeof makeCacheStats>,
  run: Run,
): Generate {
  const { model } = provider;
  const { signal } = run;
  return async (context, spec, prefix) => {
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
          try: (requestSignal) => send(context, requestSignal, start, onResponse),
          catch: identity,
        }),
        { signal },
      );
      reply = response.reply;
      const { sample, explicitZero } = response;
      if (
        signal.aborted ||
        spec.attempt > 1 ||
        httpResponses > 1 ||
        provider.inference?.cacheRetention === "none" ||
        reply.stopReason === "error" ||
        reply.stopReason === "aborted" ||
        (spec.purpose === "summary" && reply.stopReason !== "stop")
      ) {
        cache.reset();
      } else {
        const warning = cache.check(sample, prefix, explicitZero);
        if (warning) {
          run.diagnose?.({
            type: "cache_miss",
            level: "warning",
            sessionId: run.sessionId,
            runId: run.runId,
            requestIndex: start.index,
            ...warning,
          });
        }
      }
      return response;
    } finally {
      if (!reply) {
        cache.reset();
      }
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
    spec: RequestStart,
    onResponse: NonNullable<SimpleStreamOptions["onResponse"]>,
  ) {
    signal.throwIfAborted();
    let explicitZero = false;
    const options = {
      ...(await requestOptions(provider, run.sessionId, spec, requestSignal)),
      signal: requestSignal,
      onResponse,
      ...(run.diagnose && {
        onProviderStreamEvent(event: unknown) {
          explicitZero ||= reportsZeroRead(event);
        },
      }),
    };
    requestSignal.throwIfAborted();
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
          await run.textDelta(event.delta);
          signal.throwIfAborted();
        }
      }
      if (event.type === "done" || event.type === "error") {
        const reply = event.type === "done" ? event.message : event.error;
        const sample = cache.record(reply, startedAt, ttlMs);
        return { reply, streamed, sample, explicitZero };
      }
    }
    throw new Error("Provider stream ended without a final response");
  }
}

// Pi normalizes an omitted counter to zero. Check the built-in adapters'
// wire fields before treating a zero as evidence of a complete miss.
function reportsZeroRead(event: unknown) {
  if (Predicate.hasProperty(event, "usageMetadata")) {
    return zero(event.usageMetadata, "cachedContentTokenCount");
  }
  if (Predicate.hasProperty(event, "response")) {
    return reportsZeroUsage(event.response);
  }
  if (Predicate.hasProperty(event, "message")) {
    return reportsZeroUsage(event.message);
  }
  return (
    reportsZeroUsage(event) ||
    (Predicate.hasProperty(event, "choices") &&
      Array.isArray(event.choices) &&
      reportsZeroUsage(event.choices[0]))
  );
}

function zero(value: unknown, key: string) {
  return Predicate.hasProperty(value, key) && value[key] === 0;
}

function reportsZeroUsage(value: unknown) {
  if (!Predicate.hasProperty(value, "usage")) {
    return false;
  }
  const { usage } = value;
  return (
    (Predicate.hasProperty(usage, "input_tokens_details") &&
      zero(usage.input_tokens_details, "cached_tokens")) ||
    (Predicate.hasProperty(usage, "prompt_tokens_details") &&
      zero(usage.prompt_tokens_details, "cached_tokens")) ||
    zero(usage, "cached_tokens") ||
    zero(usage, "prompt_cache_hit_tokens") ||
    zero(usage, "cache_read_input_tokens")
  );
}
