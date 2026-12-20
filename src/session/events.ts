import { Schema } from "effect";

export const MessageContent = Schema.Union([
  Schema.String,
  Schema.mutable(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
        Schema.Struct({
          type: Schema.Literal("image"),
          data: Schema.String,
          mimeType: Schema.String,
        }),
      ]),
    ),
  ),
]);

/** Displayable history. A complete agent message replaces any earlier text deltas. */
export const TranscriptEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("user_message"),
    messageId: Schema.String,
    content: MessageContent,
  }),
  Schema.Struct({
    type: Schema.Literal("agent_message"),
    messageId: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("tool_start"), id: Schema.String, name: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("tool_end"),
    id: Schema.String,
    isError: Schema.Boolean,
    /** Live only. Execution handles are local to the current supervisor. */
    executionId: Schema.optionalKey(Schema.Int),
  }),
  Schema.Struct({ type: Schema.Literal("compaction"), id: Schema.String }),
]);
export type TranscriptEvent = typeof TranscriptEvent.Type;
