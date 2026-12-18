import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { compile } from "@earendil-works/pi-schema";
import { Effect, Predicate } from "effect";
import type { Bindings } from "../quickjs/backend.js";
import type { Runtime } from "../runtime.js";
import { execParameters, parseExecSource } from "./exec.js";
import { continuationBytes, makeObserver } from "./observe.js";
import type { Batch } from "./observe.js";

const validator = compile(execParameters);

function parse(call: ToolCall, raw: boolean) {
  if (call.name !== "exec") {
    throw new Error("Unknown tool. Use exec.");
  }
  if (call.argumentsError) {
    throw new Error(call.argumentsError);
  }
  const args = validator.validate(call.arguments);
  if (!args.ok) {
    throw new Error(args.errors.map((e) => [e.path, e.message].join(" ")).join(", "));
  }
  return raw ? parseExecSource(args.value.code) : args.value;
}

export function makeTools(runtime: Runtime, bindings: Bindings, raw: boolean, images: boolean) {
  const observe = makeObserver(runtime, images);
  return async (
    call: ToolCall,
    batch: Batch,
    signal: AbortSignal,
  ): Promise<{ message: ToolResultMessage; executionId?: number }> => {
    const base = { role: "toolResult" as const, toolName: call.name, toolCallId: call.id };
    try {
      signal.throwIfAborted();
      const { code, management, waitMs = 1000 } = parse(call, raw);
      const deadline = performance.now() + waitMs;
      const start = management ? runtime.manage(code) : runtime.evaluate({ code }, bindings);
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
      const free = batch.bytes - Math.max(0, batch.pending - 1) * continuationBytes;
      if (Buffer.byteLength(text) > free) {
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
  };
}
