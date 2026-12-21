import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { Effect, Predicate } from "effect";
import type { Bindings } from "../quickjs/backend.js";
import type { Runtime } from "../runtime.js";
import { parseExec } from "./exec.js";
import { availableBytes, makeObserver } from "./observe.js";
import type { Run } from "./run.js";
import type { Batch } from "./observe.js";

export function makeTools(runtime: Runtime, bindings: Bindings, raw: boolean, images: boolean) {
  const observe = makeObserver(runtime, images);
  async function execute(
    call: ToolCall,
    batch: Batch,
    signal: AbortSignal,
    toolCallId: string,
  ): Promise<{ message: ToolResultMessage; executionId?: number }> {
    const base = { role: "toolResult" as const, toolName: call.name, toolCallId: call.id };
    try {
      signal.throwIfAborted();
      const { code, management, waitMs = 1000 } = parseExec(call, raw);
      const deadline = performance.now() + waitMs;
      const start = management
        ? runtime.manage(code, toolCallId)
        : runtime.evaluate({ code }, bindings, toolCallId);
      const { content, executionId } = await Effect.runPromise(
        start.pipe(Effect.flatMap((id) => observe(id, deadline, batch))),
        { signal },
      );
      return { executionId, message: { ...base, content, isError: false, timestamp: Date.now() } };
    } catch (error) {
      let text = error instanceof Error ? error.message : String(error);
      if (Predicate.isTagged(error, "CapacityExceeded")) {
        text = raw
          ? 'Capacity full. Start exec with // @exec: {"management":true} to list or cancel executions.'
          : "Capacity full. Use exec with management: true to list or cancel executions.";
      } else if (Predicate.isTagged(error, "ManagementBusy")) {
        text = "Management slot busy. Retry after the current management execution ends.";
      }
      if (signal.aborted) {
        text = "Observation interrupted. Check list() before repeating work.";
      }
      if (Buffer.byteLength(text) > availableBytes(batch)) {
        text = "Tool call failed. Check arguments and remaining output budget.";
      }
      batch.bytes -= Buffer.byteLength(text);
      return {
        message: {
          ...base,
          isError: true,
          content: [{ type: "text", text }],
          timestamp: Date.now(),
        },
      };
    } finally {
      batch.pending--;
    }
  }

  return async (call: ToolCall, batch: Batch, run: Run, id: string) => {
    await run.toolStarted(id, call.name);
    const { message, executionId } = await execute(call, batch, run.signal, id);
    await run.emit({
      type: "tool_end",
      id,
      isError: message.isError,
      ...(executionId !== undefined && { executionId }),
    });
    return message;
  };
}
