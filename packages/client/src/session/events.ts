import { Schema } from "effect";
import { RunStart, RunStats, Stop, RequestStart, RequestRecord } from "./records.js";

export const MessageContent = Schema.Union([
  Schema.String,
  Schema.mutable(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("text"),
          text: Schema.String,
          textSignature: Schema.optionalKey(Schema.String),
        }),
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
  /** No result was recorded. The operation may have taken effect. */
  Schema.Struct({ type: Schema.Literal("tool_interrupted"), id: Schema.String }),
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

export const Progress = Schema.Union([
  TranscriptEvent,
  Schema.Struct({ type: Schema.Literal("run_start"), start: RunStart }),
  Schema.Struct({
    type: Schema.Literal("text_delta"),
    messageId: Schema.String,
    text: Schema.String,
  }),
  /** Discard provisional text for this message before a retry. */
  Schema.Struct({ type: Schema.Literal("text_reset"), messageId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("request_start"), request: RequestStart }),
  Schema.Struct({ type: Schema.Literal("request_end"), request: RequestRecord }),
  Schema.Struct({ type: Schema.Literal("run_end"), reason: Stop, stats: RunStats }),
]);
export type Progress = typeof Progress.Type;
