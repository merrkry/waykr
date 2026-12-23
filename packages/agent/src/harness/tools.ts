import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { Effect, Predicate } from "effect";
import type { ExecutionSource } from "../diagnostics.js";
import type { Bindings } from "../quickjs/backend.js";
import type { Runtime } from "../runtime.js";
import { defaultWaitMs, parseExec } from "./exec.js";
import { makeObserver } from "./observe.js";
import { modelOutput } from "./presentation.js";
import type { Run } from "./run.js";
import type { Batch } from "./presentation.js";

export function makeTools(runtime: Runtime, bindings: Bindings, raw: boolean, images: boolean) {
  const observe = makeObserver(runtime, images);
  async function execute(
    call: ToolCall,
    batch: Batch,
    signal: AbortSignal,
    source: ExecutionSource,
  ): Promise<{ message: ToolResultMessage; executionId?: number }> {
    const base = { role: "toolResult" as const, toolName: call.name, toolCallId: call.id };
    const output = modelOutput(batch);
    try {
      signal.throwIfAborted();
      const { waitMs = defaultWaitMs, ...script } = parseExec(call, raw);
      const deadline = performance.now() + waitMs;
      const start = runtime.evaluate(script, bindings, source);
      const { content, executionId } = await Effect.runPromise(
        start.pipe(Effect.flatMap((id) => observe(id, deadline, batch, output))),
        { signal },
      );
      return { executionId, message: { ...base, content, isError: false, timestamp: Date.now() } };
    } catch (error) {
      let text = error instanceof Error ? error.message : String(error);
      if (Predicate.isTagged(error, "CapacityExceeded")) {
        text = raw
          ? 'Capacity full. Start exec with // @exec: {"useReservedSlot":true} to list or cancel executions.'
          : "Capacity full. Use exec with useReservedSlot: true to list or cancel executions.";
      } else if (Predicate.isTagged(error, "ReservedSlotBusy")) {
        text = "Reserved slot busy. Retry when the script using it ends.";
      }
      if (signal.aborted) {
        text = "Observation interrupted. Check list() before repeating work.";
      }
      output.failure(text);
      return {
        message: {
          ...base,
          isError: true,
          content: output.content,
          timestamp: Date.now(),
        },
      };
    } finally {
      output.finish();
    }
  }

  return async (call: ToolCall, batch: Batch, run: Run, id: string) => {
    await run.toolStarted(id, call.name);
    const { message, executionId } = await execute(
      call,
      batch,
      run.signal,
      run.executionSource(id),
    );
    await run.emit({
      type: "tool_end",
      id,
      isError: message.isError,
      ...(executionId !== undefined && { executionId }),
    });
    return message;
  };
}
