import { Effect, Predicate, Schema } from "effect";
import { invalid } from "./input.js";
import { ExecutionRunning } from "./execution/supervisor.js";
import { collectBytes } from "./execution/io.js";
import { ImageSource } from "./execution/source.js";
import type { Runtime } from "./runtime.js";

export const maxImageBytes = 4 * 1024 * 1024;

const Image = Schema.Struct({ type: Schema.Literal("image"), source: ImageSource });

export const renderImage = Effect.fnUntraced(function* (
  runtime: Runtime,
  reference: Schema.JsonObject | Uint8Array,
) {
  if (Predicate.isUint8Array(reference)) {
    return yield* validateImage(reference);
  }
  const { source } = yield* Schema.decodeUnknownEffect(Image)(reference);
  if (source.type === "result") {
    const state = yield* runtime.status(source.id);
    if (state.status === "running") {
      return yield* new ExecutionRunning({ id: source.id });
    }
  }
  const data = yield* collectBytes(yield* runtime.source(source), maxImageBytes, "Image");
  return yield* validateImage(data);
});

const validateImage = Effect.fnUntraced(function* (data: Uint8Array) {
  if (data.byteLength > maxImageBytes) {
    return yield* invalid("Image exceeds 4 MiB");
  }
  const mimeType = imageMimeType(data);
  if (!mimeType) {
    return yield* invalid("Expected PNG, JPEG, GIF or WebP");
  }
  return { type: "image" as const, mimeType, data };
});

function imageMimeType(data: Uint8Array) {
  const starts = (...signature: Array<number>) => signature.every((v, i) => data[i] === v);
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) {
    return "image/png";
  }
  if (starts(255, 216, 255) && data[3] !== 247) {
    return "image/jpeg";
  }
  if (starts(71, 73, 70, 56, 55, 97) || starts(71, 73, 70, 56, 57, 97)) {
    return "image/gif";
  }
  if (starts(82, 73, 70, 70) && String.fromCharCode(...data.slice(8, 12)) === "WEBP") {
    return "image/webp";
  }
  return undefined;
}
