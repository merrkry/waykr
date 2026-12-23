import { Schema } from "effect";

// A bounded, non-consuming view. Execution IDs are scoped to one live session.
export const ExecutionInfo = Schema.Struct({
  id: Schema.Int,
  // The execution that started this job. Its own record may have expired.
  parentId: Schema.optionalKey(Schema.Int),
  kind: Schema.Literals(["quickjs", "process", "mcp"]),
  status: Schema.Literals(["running", "succeeded", "failed", "cancelled"]),
  foreground: Schema.Boolean,
  toolCallId: Schema.optionalKey(Schema.String),
  server: Schema.optionalKey(Schema.String),
  tool: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  exitCode: Schema.optionalKey(Schema.Int),
  signal: Schema.optionalKey(Schema.String),
  output: Schema.Uint8ArrayFromBase64,
  stderr: Schema.optionalKey(Schema.Uint8ArrayFromBase64),
});
export type ExecutionInfo = typeof ExecutionInfo.Type;
