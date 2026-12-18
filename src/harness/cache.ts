import type { AssistantMessage } from "@earendil-works/pi-ai";

interface Sample {
  provider: string;
  model: string;
  startedAt: number;
  promptTokens: number;
  cacheRead: number;
  cacheWrite: number;
  hitRate: number | undefined;
  estimatedTtlMs: number | undefined;
  gapMs: number | undefined;
}

// Pi normalizes absent cache counters to zero. A run with no evidence of
// caching cannot distinguish unsupported reporting from a series of misses.
export function makeCacheStats() {
  const recent: Array<Sample> = [];
  let requests = 0;
  let promptTokens = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let longestHitGapMs: number | undefined;
  let pending: { startedAt: number; ttlMs: number | undefined } | undefined;

  function start(ttlMs: number | undefined) {
    pending = { startedAt: Date.now(), ttlMs };
  }

  function finish(message: AssistantMessage) {
    const request = pending;
    pending = undefined;
    if (!request) {
      return;
    }
    const { startedAt, ttlMs } = request;
    const { provider, usage, stopReason } = message;
    const model = message.responseModel ?? message.model;
    const tokens = usage.input + usage.cacheRead + usage.cacheWrite;
    const last = recent.at(-1);
    const gapMs =
      last?.provider === provider && last.model === model
        ? Math.max(0, startedAt - last.startedAt)
        : undefined;
    if (gapMs !== undefined && usage.cacheRead > 0) {
      longestHitGapMs = Math.max(longestHitGapMs ?? 0, gapMs);
    }
    requests++;
    promptTokens += tokens;
    cacheRead += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
    recent.push({
      startedAt,
      provider,
      model,
      gapMs,
      promptTokens: tokens,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      hitRate: tokens && (cacheRead || cacheWrite) ? usage.cacheRead / tokens : undefined,
      estimatedTtlMs:
        tokens && stopReason !== "error" && stopReason !== "aborted" ? ttlMs : undefined,
    });
    if (recent.length > 64) {
      recent.shift();
    }
  }

  function snapshot() {
    const samples = recent.map((sample) => ({ ...sample }));
    const last = samples.at(-1);
    return {
      requests,
      promptTokens,
      cacheRead,
      cacheWrite,
      hitRate: cacheRead || cacheWrite ? cacheRead / promptTokens : undefined,
      // A hit can cover just a shared prefix. Its age does not establish a TTL.
      longestHitGapMs,
      estimatedRemainingMs:
        last?.estimatedTtlMs === undefined
          ? undefined
          : Math.max(0, last.estimatedTtlMs - Math.max(0, Date.now() - last.startedAt)),
      recent: samples,
    };
  }
  return { start, finish, snapshot };
}
