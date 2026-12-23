import { Predicate } from "effect";
import type { StoredResult } from "./result.js";
import type { RetainedSource } from "./source.js";

// Scoped diagnostics. Never include program text, arguments or result contents.
export type ExecutionTrace =
  | { type: "settled"; id: number; kind: string; status: StoredResult["status"] }
  | { type: "mcpTimeout"; server: string; tool: string }
  | { type: "waiting"; id: number; caller: number }
  | {
      type: "read";
      id: number;
      caller: number;
      source: RetainedSource["type"] | "result";
      bytes: number;
      waited?: boolean;
    };

export type Trace = (event: ExecutionTrace) => void;

// A diagnostic sink must never strand a slot or prevent waiter delivery.
export function safeTrace(sink: Trace | undefined): Trace {
  const disable = () => {
    sink = undefined;
  };
  return (event) => {
    try {
      const result = sink?.(event);
      if (Predicate.isPromise(result)) {
        void result.catch(disable);
      }
    } catch {
      disable();
    }
  };
}

export function traceResult(
  trace: Trace,
  stored: StoredResult,
  id: number,
  caller: number,
  waited: boolean,
): StoredResult {
  // A lookup can time out or be retried under backpressure. Only the
  // first read from this particular wait counts as its delivery.
  const record = (bytes: number) => {
    trace({ type: "read", source: "result", id, caller, bytes, waited });
    waited = false;
  };
  const binary = stored.binary;
  return {
    ...stored,
    read() {
      const result = stored.read();
      record(stored.size);
      return result;
    },
    ...(binary && {
      binary: {
        size: binary.size,
        read(offset: number, limit: number) {
          const data = binary.read(offset, limit);
          record(data.length);
          return data;
        },
      },
    }),
  };
}
