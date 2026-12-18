import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { Run } from "./run.js";
import type { makeCacheStats } from "./cache.js";

export type StreamFn = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

export interface Provider {
  model: Model<Api>;
  streamFn: StreamFn;
  getApiKey?: (provider: string) => string | undefined | Promise<string | undefined>;
}

export type Generate = (
  context: TranscriptContext,
  attempt: number,
  maxTokens?: number,
) => Promise<AssistantMessage>;

// Stop waiting even when an adapter ignores cancellation. A late resolution
// cannot publish a message, start a tool or change the next request's counters.
async function interruptible<A>(work: Promise<A>, signal: AbortSignal) {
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

export function makeGenerate(
  provider: Provider,
  cache: ReturnType<typeof makeCacheStats>,
  signal: AbortSignal,
  run: Run,
  progress: () => void,
): Generate {
  const { model } = provider;
  return async (context, attempt, maxTokens) => {
    signal.throwIfAborted();
    const start = run.request(attempt, maxTokens);
    let reply: AssistantMessage | undefined;
    let httpResponses = 0;
    let lastHttpStatus: number | undefined;
    // A provider can attach listeners that retain its entire request. Only
    // link the request's signal to the run while this request is in flight.
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      reply = await send(context, controller.signal, maxTokens, ({ status }) => {
        httpResponses++;
        lastHttpStatus = status;
      });
      return reply;
    } finally {
      signal.removeEventListener("abort", abort);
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
    maxTokens: number | undefined,
    onResponse: NonNullable<SimpleStreamOptions["onResponse"]>,
  ) {
    signal.throwIfAborted();
    const apiKey =
      provider.getApiKey &&
      (await interruptible(Promise.resolve(provider.getApiKey(model.provider)), signal));
    signal.throwIfAborted();
    const options = {
      signal: requestSignal,
      onResponse,
      ...(apiKey && { apiKey }),
      ...(maxTokens !== undefined && { maxTokens }),
    };
    cache.start(getPromptCacheTtlMs(model, options));
    const stream = await interruptible(
      Promise.resolve(provider.streamFn(model, context, options)),
      signal,
    );
    // Drain both streams. Awaiting just result() leaves every delta in Pi's queue.
    const iterator = stream[Symbol.asyncIterator]();
    for (;;) {
      const next = await interruptible(iterator.next(), signal);
      signal.throwIfAborted();
      if (next.done) {
        throw new Error("Provider stream ended without a final response");
      }
      const event = next.value;
      if (
        maxTokens === undefined &&
        event.type !== "start" &&
        event.type !== "done" &&
        event.type !== "error"
      ) {
        progress();
        if (event.type === "text_delta") {
          run.emit({ type: "text_delta", text: event.delta });
        }
      }
      if (event.type === "done" || event.type === "error") {
        const reply = event.type === "done" ? event.message : event.error;
        cache.finish(reply);
        return reply;
      }
    }
  }
}
