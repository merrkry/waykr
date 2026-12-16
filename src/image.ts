import { Effect, Schema, Stream } from "effect";
import { invalid } from "./execution/history.js";
import { ExecutionRunning } from "./execution/supervisor.js";
import type { ByteStream } from "./execution/io.js";
import { ImageSource } from "./execution/source.js";
import type { Session } from "./session.js";

const maxImageBytes = 4 * 1024 * 1024;

const Image = Schema.Struct({ type: Schema.Literal("image"), source: ImageSource });

export const renderImage = Effect.fnUntraced(function* (
  session: Session,
  reference: Schema.JsonObject,
) {
  const { source } = yield* Schema.decodeUnknownEffect(Image)(reference);
  if (source.type === "result") {
    const state = yield* session.observe(source.id, { maxBytes: 0 });
    if (state.status === "running") return yield* new ExecutionRunning({ id: source.id });
  }
  return yield* captureImage(yield* session.source(source));
});

function imageMimeType(data: Uint8Array) {
  const starts = (...signature: number[]) => signature.every((v, i) => data[i] === v);
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return "image/png";
  if (starts(255, 216, 255) && data[3] !== 247) return "image/jpeg";
  if (starts(71, 73, 70, 56, 55, 97) || starts(71, 73, 70, 56, 57, 97)) return "image/gif";
  if (starts(82, 73, 70, 70) && String.fromCharCode(...data.slice(8, 12)) === "WEBP")
    return "image/webp";
  return undefined;
}

const captureImage = Effect.fnUntraced(function* (stream: ByteStream) {
  let data = new Uint8Array(4096);
  let length = 0;
  yield* Stream.runForEach(stream, (chunk) => {
    const size = length + chunk.length;
    if (size > maxImageBytes) return Effect.fail(invalid("Image exceeds 4 MiB"));
    if (size > data.length) {
      const expanded = new Uint8Array(Math.min(maxImageBytes, Math.max(data.length * 2, size)));
      expanded.set(data);
      data = expanded;
    }
    data.set(chunk, length);
    length = size;
    return Effect.void;
  });
  const image = data.subarray(0, length);
  const mimeType = imageMimeType(image);
  if (!mimeType) return yield* invalid("Expected PNG, JPEG, GIF or WebP");
  return { type: "image" as const, mimeType, data: image };
});
