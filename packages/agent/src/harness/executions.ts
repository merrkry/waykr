import type { ExecutionInfo } from "@waykr/client/contract";
import { Effect } from "effect";
import type { ByteReader } from "../execution/io.js";
import type { Runtime } from "../runtime.js";
import type { Batch } from "./presentation.js";

const previewBytes = 4096;

function tail(stream: ByteReader) {
  const { start, bytes } = stream.info();
  return stream.read(Math.max(start, bytes - previewBytes), previewBytes);
}

export function executionControls(runtime: Runtime, batch: () => Batch | undefined) {
  return {
    /** All running work plus retained outcomes for the supplied IDs. Output is
     * a bounded preview independent of the model's observation cursor. */
    async executions(watch: ReadonlyArray<number> = []): Promise<ReadonlyArray<ExecutionInfo>> {
      return runtime.inspect(
        new Set(watch),
        ({ id, execution, status, label, preview, toolCallId }) => {
          const foreground = batch()?.observing.has(id) ?? false;
          const { kind, output } = execution;
          if (execution.kind === "process") {
            return {
              id,
              status,
              kind,
              foreground,
              ...(label !== undefined && { label }),
              command: preview,
              ...execution.exit,
              output: tail(execution.output),
              ...(execution.output.stderr && { stderr: tail(execution.output.stderr) }),
            };
          }
          // QuickJS output can contain atomic image references. Only expose
          // the leading text, never an encoded reference or a partial record.
          const { start } = output.info();
          return {
            id,
            status,
            kind,
            foreground,
            ...(label !== undefined && { label }),
            ...(toolCallId && { toolCallId }),
            output: output.readPage(start, previewBytes, true).data,
          };
        },
      );
    },
    /** Accept cancellation of this execution only. Its final state arrives later. */
    async cancelExecution(id: number) {
      return Effect.runPromise(runtime.cancel(id).pipe(Effect.catch(() => Effect.succeed(false))));
    },
  };
}
