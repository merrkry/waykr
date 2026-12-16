import { Effect, Stream, type PlatformError } from "effect";
import { Base64 } from "effect/encoding";
import { type History, invalid } from "../execution/history.js";

export const maxImageBytes = 4 * 1024 * 1024;

export interface ImageCapture {
  readonly _tag: "Image";
  readonly log: History;
  readonly mimeType: string;
}

function detect(data: Uint8Array) {
  const starts = (...signature: number[]) => signature.every((v, i) => data[i] === v);
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return "image/png";
  if (starts(255, 216, 255) && data[3] !== 247) return "image/jpeg";
  if (starts(71, 73, 70, 56, 55, 97) || starts(71, 73, 70, 56, 57, 97)) return "image/gif";
  if (starts(82, 73, 70, 70) && String.fromCharCode(...data.slice(8, 12)) === "WEBP")
    return "image/webp";
  return undefined;
}

export const captureImage = Effect.fnUntraced(function* (
  bytes: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  log: History,
) {
  yield* Stream.runForEach(bytes, (chunk) => {
    if (log.info().bytes + chunk.length > maxImageBytes)
      return Effect.fail(invalid("Image exceeds 4 MiB"));
    log.append(chunk);
    return Effect.void;
  });
  log.end();
  if (log.info().start) return yield* invalid("Image expired during capture");
  const mimeType = detect(log.read(0, 12));
  if (!mimeType) return yield* invalid("Expected PNG, JPEG, GIF or WebP");
  return { _tag: "Image", log, mimeType } satisfies ImageCapture;
});

export function imageBlock({ log, mimeType }: ImageCapture) {
  const { start, bytes } = log.info();
  if (start) return { expired: true };
  return { type: "image" as const, mimeType, data: Base64.encode(log.read(0, bytes)) };
}
