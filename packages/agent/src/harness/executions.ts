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
        ({ identity, execution, status, preview, toolCallId }) => {
          const foreground = batch()?.observing.has(identity.id) ?? false;
          const { kind } = execution;
          if (execution.kind === "mcp") {
            return {
              ...identity,
              status,
              kind,
              foreground,
              server: execution.server,
              tool: execution.tool,
              output: new Uint8Array(),
            };
          }
          if (execution.kind === "process") {
            return {
              ...identity,
              status,
              kind,
              foreground,
              command: preview,
              ...execution.exit,
              output: tail(execution.output),
              ...(execution.output.stderr && { stderr: tail(execution.output.stderr) }),
            };
          }
          // QuickJS output can contain atomic image references. Only expose
          // the leading text, never an encoded reference or a partial record.
          const { output } = execution;
          const { start } = output.info();
          return {
            ...identity,
            status,
            kind,
            foreground,
            ...(toolCallId && { toolCallId }),
            output: output.readPage(start, previewBytes, true).data,
          };
        },
      );
    },
    /** Request cancellation, optionally including descendants. Its final state arrives later. */
    async cancelExecution(id: number, options?: { recursive?: boolean }) {
      return Effect.runPromise(
        runtime.cancel(id, options).pipe(Effect.catch(() => Effect.succeed(false))),
      );
    },
  };
}
