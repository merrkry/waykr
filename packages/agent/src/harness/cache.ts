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

  function record(message: AssistantMessage, startedAt: number, ttlMs?: number) {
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
    const sample = {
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
    };
    recent.push(sample);
    if (recent.length > 64) {
      recent.shift();
    }
    return sample;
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
  return { record, snapshot, ...makeMonitor() };
}

export type Prefix =
  | { phase: "append"; noticeTokens: number }
  | { phase: "post_compaction"; noticeTokens: number; sharedTokens: number }
  | { phase: "summary"; sharedTokens: number };

interface WarmPrefix {
  startedAt: number;
  ttlMs: number;
  tokens: number;
}

// A standalone summary has its own prompt. It neither consumes nor refreshes
// the conversation's cache lifetime, even across several summarization passes.
function makeMonitor() {
  let conversation: WarmPrefix | undefined;
  let summary: WarmPrefix | undefined;
  let last: Sample | undefined;

  function reset() {
    conversation = summary = last = undefined;
  }

  function check(sample: Sample, prefix: Prefix, explicitZero = false) {
    const { provider, model, startedAt, cacheRead, cacheWrite, promptTokens } = sample;
    if (
      ![promptTokens, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      cacheRead + cacheWrite > promptTokens
    ) {
      reset();
      return;
    }
    if (last?.provider !== provider || last.model !== model || startedAt < last.startedAt) {
      reset();
    }
    last = sample;
    const previous = prefix.phase === "summary" ? summary : conversation;
    // Count only a proven read or write. In particular a long, freshly
    // appended suffix may not have been cached. Notices last one inference.
    const noticeTokens = prefix.phase === "summary" ? 0 : prefix.noticeTokens;
    const next = {
      startedAt,
      ttlMs: sample.estimatedTtlMs ?? 300_000,
      tokens: Math.min(cacheRead + cacheWrite, promptTokens - noticeTokens),
    };
    if (prefix.phase === "summary") {
      summary = next;
    } else {
      conversation = next;
      summary = undefined;
    }
    if (
      !previous ||
      startedAt - previous.startedAt >= previous.ttlMs ||
      (!explicitZero && !cacheRead && !cacheWrite)
    ) {
      return;
    }
    const expectedRead = Math.min(
      previous.tokens,
      promptTokens,
      prefix.phase === "append" ? Infinity : prefix.sharedTokens,
    );
    // Pi ignores up to 1024 tokens of cache breakpoint noise. Also require
    // a quarter of the reusable prefix to be lost on large prompts.
    const loss = expectedRead - cacheRead;
    if (loss > 1024 && loss >= expectedRead / 4) {
      return {
        phase: prefix.phase,
        expectedRead,
        cacheRead,
        cacheWrite,
        promptTokens,
        gapMs: startedAt - previous.startedAt,
      };
    }
  }
  return { reset, check };
}
