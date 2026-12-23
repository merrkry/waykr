import type { ToolCall } from "@earendil-works/pi-ai";
import { Schema } from "effect";
import { Label } from "../input.js";

export const defaultWaitMs = 1000;
export const maxWaitMs = 30 * 60 * 1000;

const options = Schema.Struct({
  label: Schema.optionalKey(Label.annotate({ description: "Unique task name for lookup(label)." })),
  waitMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxWaitMs })).annotate({
      description: `Maximum observation time in ms, default ${defaultWaitMs}. Waiting never cancels work.`,
    }),
  ),
  useReservedSlot: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Use the time-limited slot for recovery when normal slots are full.",
    }),
  ),
});

const parameters = Schema.Struct({
  code: Schema.String.annotate({ description: "JavaScript async function body." }),
  ...options.fields,
});
const strict = { onExcessProperty: "error" } as const;
export const execParameters = Schema.toJsonSchemaDocument(parameters, strict).schema;
const decode = Schema.decodeUnknownSync(parameters, strict);
const pragma = Schema.decodeUnknownSync(Schema.fromJsonString(options), strict);

export function parseExec(call: ToolCall, raw: boolean) {
  if (call.name !== "exec") {
    throw new Error("Unknown tool. Use exec.");
  }
  if (call.argumentsError) {
    throw new Error(call.argumentsError);
  }
  const args = decode(call.arguments);
  return raw ? parseExecSource(args.code) : args;
}

// Leave the comment in the source so QuickJS line numbers match the submitted code.
export function parseExecSource(code: string): typeof parameters.Type {
  const match = /^[ \t]*\/\/[ \t]*@exec:[ \t]*([^\r\n]*)/.exec(code);
  if (match?.[1] === undefined) {
    return { code };
  }
  try {
    return { code, ...pragma(match[1]) };
  } catch (error) {
    throw new Error(`Invalid @exec options (label, waitMs, useReservedSlot): ${String(error)}`, {
      cause: error,
    });
  }
}
