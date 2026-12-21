import { randomUUID } from "node:crypto";
import { fitsFrame } from "@waykr/client/protocol";
import type { Execution, Failure, Frame, OnDisconnect } from "@waykr/client/protocol";
import { Effect, Queue, Stream } from "effect";
import type { Agent, RunEvent, RunResult } from "../index.js";

interface Operation {
  clientId: number;
  handle: string;
  controller: AbortController;
  delivered?: () => void;
}

function safeResult(result: RunResult): RunResult {
  // Provider and storage failures may include credentials or raw response bodies.
  return "error" in result ? { ...result, error: "Agent run failed" } : result;
}

export function makeExecutions(failure: (error: unknown) => Failure) {
  const active = new Map<string, Operation>();

  function execute(
    clientId: number,
    agent: Agent,
    input: Execution,
    onDisconnect: typeof OnDisconnect.Type,
  ) {
    return Stream.callback<Frame, Failure>(
      (queue) =>
        Effect.gen(function* () {
          const operation = randomUUID();
          const controller = new AbortController();
          const entry: Operation = { clientId, handle: input.handle, controller };
          active.set(operation, entry);
          if (input.aborted) {
            controller.abort();
          }
          let oversized = false;
          function send(frame: Frame) {
            if (!active.has(operation)) {
              return;
            }
            if (oversized || !fitsFrame(frame)) {
              oversized = true;
              controller.abort();
              return;
            }
            Queue.offerUnsafe(queue, frame);
          }
          // Transport acks only confirm buffering. Wait for the caller's callback
          // before advancing the harness, without blocking cancellation or receipts.
          function onEvent({ runId, sessionId: _, ...progress }: RunEvent) {
            if (!active.has(operation)) {
              return;
            }
            const delivered = Promise.withResolvers<void>();
            entry.delivered = delivered.resolve;
            send({ _tag: "Event", runId, progress });
            return delivered.promise;
          }
          // The RPC runtime interrupts streams before running the disconnect hook.
          // Preserve opted-in work until the host can detach its handle.
          async function drive(interrupted: AbortSignal) {
            const options = {
              signal:
                onDisconnect === "detach"
                  ? controller.signal
                  : AbortSignal.any([controller.signal, interrupted]),
              ...(input.events && { onEvent }),
              ...(input.timeoutMs !== undefined && { timeoutMs: input.timeoutMs }),
            };
            send({ _tag: "Ready", operation });
            if (input.mode === "run") {
              const result = await agent.run(input.input, options);
              send({ _tag: "Result", result: safeResult(result) });
              return;
            }
            const { runId, messageId, completion } = await agent.submit(input.input, {
              ...options,
              steer: input.mode === "steer",
              ...(input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
            });
            send({ _tag: "Receipt", runId, messageId, pending: completion !== undefined });
            if (completion) {
              send({ _tag: "Result", result: safeResult(await completion) });
            }
          }
          yield* Effect.tryPromise({ try: drive, catch: failure }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                active.delete(operation);
                entry.delivered?.();
              }),
            ),
          );
          if (oversized) {
            return yield* Effect.fail("tooLarge" as const);
          }
          yield* Queue.end(queue);
        }),
      // At most one ready frame, receipt, unacknowledged event and result.
      { bufferSize: 4 },
    ).pipe(Stream.rechunk(1));
  }

  return {
    execute,
    control(clientId: number, handle: string, operation: string, action: "ack" | "cancel") {
      const entry = active.get(operation);
      // A late signal or callback belongs only to its original invocation.
      if (entry?.clientId !== clientId || entry.handle !== handle) {
        return;
      }
      if (action === "cancel") {
        entry.controller.abort();
      } else {
        entry.delivered?.();
        delete entry.delivered;
      }
    },
  };
}
