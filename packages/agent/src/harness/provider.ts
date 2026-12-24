import { getPromptCacheTtlMs, isContextOverflow, retryAssistantCall } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { RequestSpec } from "@waykr/client/contract";
import { Effect, Predicate } from "effect";
import { emptyUsage } from "./run.js";
import type { Run } from "./run.js";
import type { makeCacheStats, Prefix } from "./cache.js";
import { requestOptions } from "../providers.js";
import type { Provider } from "../providers.js";

export type NewRequest = (
  purpose: RequestSpec["purpose"],
) => (
  context: TranscriptContext,
  prefix: Prefix,
) => Promise<{ reply: AssistantMessage; streamed: boolean; overflow: boolean }>;

export function makeRequests(
  provider: Provider,
  cache: ReturnType<typeof makeCacheStats>,
  run: Run,
): NewRequest {
  const { model } = provider;
  const { signal } = run;
  // Keep attempt numbers continuous across overflow recovery. Each new
  // prompt gets its own Pi retry loop.
  return (purpose) => {
    let attempt = 0;
    return async (context, prefix) => {
      let last!: Awaited<ReturnType<typeof request>>;
      await retryAssistantCall(
        async () => {
          last = await request(context, { purpose, attempt: ++attempt }, prefix);
          signal.throwIfAborted();
          // A gateway can wrap an overflow or access denial in "Provider
          // returned error". Hide that text from Pi's transient classifier.
          return last.overflow || last.denied ? { ...last.reply, errorMessage: "" } : last.reply;
        },
        { enabled: true, maxRetries: 3, baseDelayMs: 1000 },
        signal,
        {
          onRetryScheduled(_, _max, delayMs) {
            run.diagnose?.({
              type: "inference_retry",
              sessionId: run.sessionId,
              runId: run.runId,
              requestIndex: last.index,
              purpose,
              delayMs,
              reason:
                last.streamed || last.lastHttpStatus === 200
                  ? "stream_error"
                  : last.lastHttpStatus === undefined
                    ? "provider_error"
                    : "http_error",
            });
            if (last.visible) {
              return run.resetText();
            }
          },
        },
      );
      // Pi normalizes a cancelled backoff into an aborted response.
      signal.throwIfAborted();
      return last;
    };
  };

  async function request(context: TranscriptContext, spec: RequestSpec, prefix: Prefix) {
    signal.throwIfAborted();
    const start = await run.request(spec);
    let reply: AssistantMessage | undefined;
    let errorMessage: string | undefined;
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
          try: (requestSignal) => send(context, requestSignal, spec.purpose, onResponse),
          catch(error) {
            if (!signal.aborted) {
              errorMessage = error instanceof Error ? error.message : String(error);
            }
            return error;
          },
        }),
        { signal },
      );
      reply = response.reply;
      if (reply.stopReason === "error") {
        errorMessage = reply.errorMessage;
      }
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
      const denied = lastHttpStatus === 401 || lastHttpStatus === 402 || lastHttpStatus === 403;
      return {
        reply,
        denied,
        streamed: response.streamed,
        visible: response.visible,
        overflow: !denied && isContextOverflow(reply, model.contextWindow),
        index: start.index,
        lastHttpStatus,
      };
    } finally {
      if (!reply) {
        cache.reset();
      }
      await run.record(
        {
          ...start,
          endedAt: Date.now(),
          httpResponses,
          ...(lastHttpStatus !== undefined && { lastHttpStatus }),
          stopReason: reply?.stopReason ?? (signal.aborted ? "aborted" : "error"),
          ...(reply && { usage: reply.usage, responseModel: reply.responseModel ?? reply.model }),
        },
        errorMessage,
      );
    }
  }

  async function send(
    context: TranscriptContext,
    requestSignal: AbortSignal,
    purpose: RequestSpec["purpose"],
    onResponse: NonNullable<SimpleStreamOptions["onResponse"]>,
  ) {
    signal.throwIfAborted();
    let explicitZero = false;
    const options = {
      ...(await requestOptions(provider, run.sessionId, requestSignal)),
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
    let visible = false;
    let partial: AssistantMessage | undefined;
    function finish(reply: AssistantMessage) {
      const sample = cache.record(reply, startedAt, ttlMs);
      return { reply, streamed, visible, sample, explicitZero };
    }
    // Awaiting just result() leaves every delta in Pi's queue.
    for await (const event of stream) {
      // A late event must not reach the consumer or update the next run's counters.
      signal.throwIfAborted();
      if (event.type === "done" || event.type === "error") {
        return finish(event.type === "done" ? event.message : event.error);
      }
      partial = event.partial;
      if (event.type !== "start") {
        streamed = true;
      }
      if (purpose === "conversation" && event.type === "text_delta" && event.delta) {
        visible = true;
        await run.textDelta(event.delta);
        signal.throwIfAborted();
      }
    }
    signal.throwIfAborted();
    return finish({
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: startedAt,
      content: [],
      ...(partial?.responseModel && { responseModel: partial.responseModel }),
      usage: partial?.usage ?? emptyUsage(),
      stopReason: "error",
      errorMessage: "Provider stream ended without a final response",
    });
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
