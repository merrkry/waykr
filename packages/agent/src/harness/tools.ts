import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { Effect, Predicate } from "effect";
import type { Bindings } from "../quickjs/backend.js";
import type { Runtime } from "../runtime.js";
import { parseExec } from "./exec.js";
import { makeObserver } from "./observe.js";
import { modelOutput } from "./presentation.js";
import type { Run } from "./run.js";
import type { Batch } from "./presentation.js";
import { makeDefaultWait } from "./wait.js";

export function makeTools(
  runtime: Runtime,
  bindings: Bindings,
  raw: boolean | (() => boolean),
  images: boolean | (() => boolean),
) {
  const isRaw = typeof raw === "function" ? raw : () => raw;
  const observe = makeObserver(runtime, images);
  const defaultWait = makeDefaultWait();
  async function execute(
    call: ToolCall,
    batch: Batch,
    signal: AbortSignal,
    toolCallId: string,
    runId: string,
  ): Promise<{ message: ToolResultMessage; executionId?: number }> {
    const base = { role: "toolResult" as const, toolName: call.name, toolCallId: call.id };
    const output = modelOutput(batch);
    const rawMode = isRaw();
    let startedId: number | undefined;
    try {
      signal.throwIfAborted();
      const { waitMs, ...script } = parseExec(call, rawMode);
      const explicit = waitMs !== undefined;
      const budgetMs = explicit ? waitMs : defaultWait.next();
      const startedAt = performance.now();
      const deadline = startedAt + budgetMs;
      const start = runtime.evaluate(script, bindings, toolCallId, runId).pipe(
        Effect.tap((id) =>
          Effect.sync(() => {
            startedId = id;
          }),
        ),
      );
      const { content, executionId, timedOut, woken } = await Effect.runPromise(
        start.pipe(Effect.flatMap((id) => observe(id, deadline, batch, output))),
        { signal },
      );
      if (!explicit && !woken && !signal.aborted) {
        defaultWait.record({
          durationMs: performance.now() - startedAt,
          usedWaitMs: budgetMs,
          timedOut,
        });
      }
      return { executionId, message: { ...base, content, isError: false, timestamp: Date.now() } };
    } catch (error) {
      let text = error instanceof Error ? error.message : String(error);
      if (Predicate.isTagged(error, "CapacityExceeded")) {
        text = rawMode
          ? 'Capacity full. Start exec with // @exec: {"useReservedSlot":true} to list or cancel executions.'
          : "Capacity full. Use exec with useReservedSlot: true to list or cancel executions.";
      } else if (Predicate.isTagged(error, "ReservedSlotBusy")) {
        text = "Reserved slot busy. Retry when the script using it ends.";
      }
      if (signal.aborted) {
        text =
          startedId !== undefined
            ? `Observation of execution ${startedId} interrupted. Check list() or return execution(${startedId}) before repeating work.`
            : "Observation interrupted. Check list() before repeating work.";
      }
      output.failure(text);
      return {
        ...(startedId !== undefined && { executionId: startedId }),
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
    const { message, executionId } = await execute(call, batch, run.signal, id, run.runId);
    await run.emit({
      type: "tool_end",
      id,
      isError: message.isError,
      ...(executionId !== undefined && { executionId }),
    });
    return message;
  };
}
