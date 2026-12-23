import { Schema } from "effect";
import { Label } from "../input.js";

const stream = {
  id: Schema.Natural,
  stream: Schema.Literals(["stdout", "stderr", "output"]),
};
export const LiveOutput = Schema.Struct({ type: Schema.Literal("output"), ...stream });
const Snapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  ...stream,
  until: Schema.Natural,
  eof: Schema.Boolean,
});
const OutputSource = Schema.Union([LiveOutput, Snapshot]);
export type OutputSource = typeof OutputSource.Type;
const FileSource = Schema.Struct({ type: Schema.Literal("file"), path: Schema.String });
const ResultSource = Schema.Struct({
  type: Schema.Literal("result"),
  id: Schema.Natural,
  // The model sees the length as a hint. Reads use the stored result's size.
  byteLength: Schema.optionalKey(Schema.Natural),
});
const retained = { id: Schema.Natural, attachment: Schema.Natural };
export const ReplySource = Schema.Struct({
  type: Schema.Literal("reply"),
  ...retained,
});
export const AttachmentSource = Schema.Struct({
  type: Schema.Literal("attachment"),
  ...retained,
  part: Schema.Natural,
});
export const McpSource = Schema.Union([ReplySource, AttachmentSource]);
export type McpSource = typeof McpSource.Type;
export const PublicationRef = Schema.Struct({
  type: Schema.Literal("publication"),
  id: Schema.Natural,
  publication: Schema.Natural,
  format: Schema.Literals(["json", "bytes"]),
  byteLength: Schema.Natural,
  label: Schema.optionalKey(Label),
});
export type PublicationRef = typeof PublicationRef.Type;
export const RetainedSource = Schema.Union([McpSource, PublicationRef]);
export type RetainedSource = typeof RetainedSource.Type;
export const ByteSource = Schema.Union([FileSource, ResultSource, OutputSource, RetainedSource]);
export type ByteSource = typeof ByteSource.Type;

export const ImageSource = Schema.Union([
  FileSource,
  ResultSource,
  AttachmentSource,
  PublicationRef,
  Snapshot,
]);
