import type { ExecutionInfo } from "@waykr/client/contract";
import { Effect } from "effect";
import type { Runtime } from "../runtime.js";
import type { Batch } from "./presentation.js";

const previewBytes = 4096;

export function executionControls(
  getRuntime: Runtime | (() => Runtime),
  batch: () => Batch | undefined,
) {
  const runtime = typeof getRuntime === "function" ? getRuntime : () => getRuntime;
  return {
    /** All running work plus retained outcomes for the supplied IDs. Output is
     * a bounded preview independent of the model's observation cursor. */
    async executions(watch: ReadonlyArray<number> = []): Promise<ReadonlyArray<ExecutionInfo>> {
      return runtime().inspect(
        new Set(watch),
        ({ identity, execution, status, preview, toolCallId }) => {
          const foreground = batch()?.observing.has(identity.id) ?? false;
          const { kind, output } = execution;
          if (execution.kind === "process") {
            return {
              ...identity,
              status,
              kind,
              foreground,
              command: preview,
              ...execution.exit,
              output: execution.output.readTail(previewBytes),
              ...(execution.output.stderr && {
                stderr: execution.output.stderr.readTail(previewBytes),
              }),
            };
          }
          return {
            ...identity,
            status,
            kind,
            foreground,
            ...(toolCallId && { toolCallId }),
            output: output.readTail(previewBytes),
          };
        },
      );
    },
    /** Accept cancellation of this execution only. Its final state arrives later. */
    async cancelExecution(id: number) {
      return Effect.runPromise(
        runtime()
          .cancel(id)
          .pipe(Effect.catch(() => Effect.succeed(false))),
      );
    },
  };
}
