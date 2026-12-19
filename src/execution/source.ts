import { Schema } from "effect";

export const OutputSource = Schema.Struct({
  type: Schema.Literal("output"),
  id: Schema.Natural,
  stream: Schema.Literals(["stdout", "stderr", "combined"]),
  until: Schema.optionalKey(Schema.Natural),
});
export type OutputSource = typeof OutputSource.Type;
const FileSource = Schema.Struct({ type: Schema.Literal("file"), path: Schema.String });
const ResultSource = Schema.Struct({ type: Schema.Literal("result"), id: Schema.Natural });
export const ByteSource = Schema.Union([FileSource, ResultSource, OutputSource]);
export type ByteSource = typeof ByteSource.Type;

export const ImageSource = Schema.Union([
  FileSource,
  ResultSource,
  Schema.Struct({ ...OutputSource.fields, until: Schema.Natural }),
]);
