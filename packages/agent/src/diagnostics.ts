import { Effect, Fiber, Queue } from "effect";
import type { Cause } from "effect";

export interface RequestOrigin {
  sessionId: string;
  runId: string;
  requestIndex: number;
}

interface ExecutionOrigin extends RequestOrigin {
  /** Position in the transcript, independent of provider-assigned IDs. */
  toolCallId: string;
}

export interface ExecutionSource {
  origin: ExecutionOrigin;
  diagnose: Diagnose | undefined;
}

interface ExecutionFields extends ExecutionOrigin {
  executionId: number;
  parentId?: number;
  kind: "quickjs" | "process" | "mcp";
}

// Only fixed-size metadata and locally generated identifiers belong here.
export type DiagnosticEvent =
  | (RequestOrigin & {
      type: "inference_retry";
      purpose: "conversation" | "summary";
      reason: "stream_error" | "http_error" | "provider_error";
      delayMs: number;
    })
  | (RequestOrigin & {
      type: "cache_miss";
      level: "warning";
      phase: "append" | "summary" | "post_compaction";
      expectedRead: number;
      cacheRead: number;
      cacheWrite: number;
      promptTokens: number;
      gapMs: number;
    })
  | (ExecutionFields & { type: "execution_start" })
  | (ExecutionFields & {
      type: "execution_end";
      status: "succeeded" | "failed" | "cancelled";
      durationMs: number;
      exitCode?: number;
      signal?: string;
      mcpIsError?: boolean;
      resultError?: "InvalidResult" | "ResultTooLarge";
    });

export type DiagnosticRecord = { timestamp: number } & (
  | DiagnosticEvent
  | { type: "diagnostics_dropped"; count: number }
);

export type Diagnose = (event: DiagnosticEvent) => void;
export type DiagnosticSink = (
  record: DiagnosticRecord,
  signal: AbortSignal,
) => void | Promise<void>;

export const makeDiagnostics = Effect.fnUntraced(function* (sink: DiagnosticSink) {
  const queue = yield* Queue.dropping<DiagnosticRecord, Cause.Done>(256);
  let dropped = 0;
  let reported = 0;
  let pending = 0;
  const diagnose: Diagnose = (event) => {
    if (Queue.offerUnsafe(queue, { ...event, timestamp: Date.now() })) {
      pending++;
    } else {
      dropped++;
    }
  };
  const write = (record: DiagnosticRecord) =>
    Effect.tryPromise(async (signal) => sink(record, signal)).pipe(Effect.isSuccess);
  const deliver = Effect.gen(function* () {
    const record = yield* Queue.take(queue);
    if (!(yield* write(record))) {
      dropped++;
    }
    pending--;
    // Report losses even if the last producer has stopped. A failed report
    // stays outstanding until the next record, without a retry loop.
    const count = dropped - reported;
    if (count && (yield* write({ type: "diagnostics_dropped", timestamp: Date.now(), count }))) {
      reported += count;
    }
  });
  const worker = yield* Effect.forkScoped(Effect.forever(deliver).pipe(Effect.ignore));
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Queue.end(queue);
      yield* Effect.timeoutOption(Fiber.await(worker), 250);
      yield* Fiber.interrupt(worker);
      dropped += pending;
      yield* Queue.shutdown(queue);
    }),
  );
  return { diagnose, dropped: () => dropped };
});
