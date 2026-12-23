import { Effect, Stream } from "effect";
import type { RpcClient, RpcGroup } from "effect/rpc";
import type { RunOptions, Submission, SubmitOptions } from "../session/run.js";
import type { RunResult } from "../session/records.js";
import { fitsFrame, protocolVersion } from "./protocol.js";
import type { Execution, Frame, service } from "./protocol.js";
import { ConnectionError } from "./socket.js";

type Client = RpcClient.RpcClient<RpcGroup.Rpcs<typeof service>, unknown>;
type Input = Execution["input"];
type Receipt = Extract<Frame, { _tag: "Receipt" }>;

function checked<T extends object>(payload: T) {
  if (!fitsFrame(payload)) {
    throw new RangeError("Request exceeds the protocol frame limit");
  }
  return payload;
}

export function remoteRuns(
  client: Client,
  handle: string,
  sessionId: string,
  failure: (error: unknown) => Error,
  release: () => Promise<void>,
) {
  const ref = { protocol: protocolVersion, handle } as const;

  // A unary abort can otherwise overtake the initialization of a stream.
  // Serialize admission only. Queued prompts can still be cancelled before insertion.
  let admitted = Promise.resolve();
  function ordered(action: () => Promise<void>) {
    const next = admitted.then(action);
    admitted = next.catch(() => {});
    return next;
  }

  async function observe(
    input: Input,
    { signal, timeoutMs, onEvent, idempotencyKey, steer }: SubmitOptions,
    accept?: (receipt: Receipt) => void,
  ) {
    const payload = {
      ...ref,
      mode: !accept ? "run" : steer ? "steer" : "submit",
      input: structuredClone(input),
      events: !!onEvent,
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(idempotencyKey !== undefined && { idempotencyKey }),
    } as const;
    const previous = admitted;
    const ready = Promise.withResolvers<void>();
    admitted = ready.promise;
    let operation: string | undefined;
    let ended = false;
    function control(action: "ack" | "cancel") {
      if (operation && !ended) {
        // Loss of this socket also terminates the execution stream.
        void Effect.runPromise(client.control({ ...ref, operation, action })).catch(() => {});
      }
    }
    const cancel = () => control("cancel");
    async function deliver({ progress, runId }: Extract<Frame, { _tag: "Event" }>) {
      try {
        await onEvent?.({ ...progress, runId, sessionId });
      } catch {
        onEvent = undefined;
      }
      control("ack");
    }

    try {
      await previous;
      if (accept) {
        signal?.throwIfAborted();
      }
      const frames = client
        .execute(checked({ ...payload, aborted: signal?.aborted ?? false }), {
          streamBufferSize: 1,
        })
        .pipe(Stream.mapError(failure));
      for await (const frame of Stream.toAsyncIterable(frames)) {
        switch (frame._tag) {
          case "Ready":
            operation = frame.operation;
            ready.resolve();
            signal?.addEventListener("abort", cancel, { once: true });
            if (signal?.aborted) {
              cancel();
            }
            break;
          case "Receipt":
            accept?.(frame);
            if (!frame.pending) {
              return;
            }
            break;
          case "Event":
            // Keep reading so a timeout or cancellation can finish even if
            // the callback never settles. The server waits for its ack.
            void deliver(frame);
            break;
          case "Result":
            return frame.result;
        }
      }
      throw new ConnectionError("Unexpected end of Waykr run");
    } finally {
      ready.resolve();
      ended = true;
      signal?.removeEventListener("abort", cancel);
    }
  }

  let disposed: Promise<void> | undefined;
  let detached = false;
  const close = () =>
    (disposed ??= ordered(async () => {
      if (!detached) {
        await release();
      }
    }));
  return {
    close,
    [Symbol.asyncDispose]: close,
    /** Relinquish this handle. Pending observations reject with SessionError("detached").
     * Keep the submission receipt to inspect the outcome on a new attachment. */
    detach() {
      return ordered(async () => {
        await Effect.runPromise(client.detachSession(ref).pipe(Effect.mapError(failure)));
        detached = true;
      });
    },
    async run(input: Input, options: RunOptions = {}): Promise<RunResult> {
      const result = await observe(input, options);
      if (!result) {
        throw new ConnectionError("Missing Waykr run result");
      }
      return result;
    },
    async submit(input: Input, options: SubmitOptions = {}): Promise<Submission> {
      const receipt = Promise.withResolvers<Submission>();
      let completion: PromiseWithResolvers<RunResult> | undefined;
      void observe(input, options, ({ messageId, runId, pending }) => {
        if (pending) {
          completion = Promise.withResolvers<RunResult>();
          void completion.promise.catch(() => {});
        }
        receipt.resolve({
          messageId,
          runId,
          ...(completion && { completion: completion.promise }),
        });
      }).then(
        (result) => {
          if (result && completion) {
            completion.resolve(result);
          } else if (result) {
            receipt.reject(new ConnectionError("Missing Waykr submission receipt"));
          }
        },
        (error: unknown) => (completion ?? receipt).reject(error),
      );
      return receipt.promise;
    },
    async abort(runId?: string) {
      await ordered(() =>
        Effect.runPromise(
          client
            .abort(checked({ ...ref, ...(runId !== undefined && { runId }) }))
            .pipe(Effect.mapError(failure)),
        ),
      );
    },
    async steer(content: string) {
      await ordered(() =>
        Effect.runPromise(
          client.steer(checked({ ...ref, content })).pipe(Effect.mapError(failure)),
        ),
      );
    },
    async executions(watch: ReadonlyArray<number> = []) {
      return Effect.runPromise(
        client.executions(checked({ ...ref, watch })).pipe(Effect.mapError(failure)),
      );
    },
    async cancelExecution(id: number, options?: { recursive?: boolean }) {
      return Effect.runPromise(
        client.cancelExecution(checked({ ...ref, id, ...options })).pipe(Effect.mapError(failure)),
      );
    },
    async cacheStats() {
      return Effect.runPromise(client.cacheStats(ref).pipe(Effect.mapError(failure)));
    },
    async currentRunId() {
      await admitted;
      return (
        (await Effect.runPromise(client.currentRunId(ref).pipe(Effect.mapError(failure)))) ??
        undefined
      );
    },
    async waitForRun(runId: string) {
      return (
        (await Effect.runPromise(
          client.waitForRun(checked({ ...ref, runId })).pipe(Effect.mapError(failure)),
        )) ?? undefined
      );
    },
    async getRun(runId: string) {
      return (
        (await Effect.runPromise(
          client.getRun(checked({ ...ref, runId })).pipe(Effect.mapError(failure)),
        )) ?? undefined
      );
    },
    async getRequests(runId: string, after = 0, limit = 100) {
      return Effect.runPromise(
        client.getRequests(checked({ ...ref, runId, after, limit })).pipe(Effect.mapError(failure)),
      );
    },
  };
}
