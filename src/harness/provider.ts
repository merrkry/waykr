import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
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
  maxTokens?: number,
) => Promise<AssistantMessage>;

// Stop waiting even when an adapter ignores cancellation. A late resolution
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

export function makeGenerate(
  provider: Provider,
  cache: ReturnType<typeof makeCacheStats>,
  signal: AbortSignal,
  delta: (text: string) => void,
): Generate {
  const { model } = provider;
  return async (context, maxTokens) => {
    signal.throwIfAborted();
    const apiKey =
      provider.getApiKey &&
      (await interruptible(Promise.resolve(provider.getApiKey(model.provider)), signal));
    signal.throwIfAborted();
    const options = {
      signal,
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
      if (event.type === "text_delta" && maxTokens === undefined) {
        delta(event.delta);
      }
      if (event.type === "done" || event.type === "error") {
        const reply = event.type === "done" ? event.message : event.error;
        cache.finish(reply);
        return reply;
      }
    }
  };
}
