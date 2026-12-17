import { Effect, Stream } from "effect";
import type { PlatformError } from "effect";
import { invalid } from "./history.js";
import type { History } from "./history.js";

export type ByteStream = Stream.Stream<Uint8Array, PlatformError.PlatformError>;
export type ByteReader = Pick<History, "info" | "read" | "readPage" | "waitFor" | "stream">;

export interface ByteWriter {
  write(bytes: Uint8Array): void;
  close(): void;
}

export const collectBytes = Effect.fnUntraced(function* (
  stream: ByteStream,
  limit: number,
  label: string,
) {
  let data = new Uint8Array(4096);
  let length = 0;
  yield* Stream.runForEach(stream, (chunk) => {
    const size = length + chunk.length;
    if (size > limit) {
      return Effect.fail(invalid(`${label} exceeds ${limit / (1024 * 1024)} MiB`));
    }
    if (size > data.length) {
      const expanded = new Uint8Array(Math.min(limit, Math.max(data.length * 2, size)));
      expanded.set(data);
      data = expanded;
    }
    data.set(chunk, length);
    length = size;
    return Effect.void;
  });
  return data.subarray(0, length);
});
