import type { ToolCall } from "@earendil-works/pi-ai";
import { Schema } from "effect";

export const maxWaitMs = 30 * 60 * 1000;

const options = Schema.Struct({
  waitMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxWaitMs })).annotate({
      description: "Maximum observation time in ms, default 1000. Waiting never cancels work.",
    }),
  ),
  management: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "If normal slots are full, set true to use a reserved, time-limited slot. It can inspect, cancel or release existing work but cannot launch new work.",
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
    throw new Error(`Invalid @exec options (waitMs, management): ${String(error)}`, {
      cause: error,
    });
  }
}
