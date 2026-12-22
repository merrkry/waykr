import { Effect, Stream } from "effect";
import type { PlatformError } from "effect";
import { invalid } from "../input.js";
import type { History } from "./history.js";

export type ByteStream = Stream.Stream<Uint8Array, PlatformError.PlatformError>;
export type ByteReader = Pick<
  History,
  "info" | "read" | "readPage" | "readTail" | "waitFor" | "stream"
>;

export interface ByteWriter {
  write(bytes: Uint8Array, last?: boolean): Effect.Effect<void, PlatformError.PlatformError>;
  readonly close: Effect.Effect<void, PlatformError.PlatformError>;
}

export function collectBytes(stream: ByteStream, limit: number, label: string) {
  return stream.pipe(
    Stream.limitBytes(limit, () =>
      Stream.fail(invalid(`${label} exceeds ${limit / (1024 * 1024)} MiB`)),
    ),
    Stream.mkUint8Array,
  );
}

// A cut through a live stream can end with an unfinished UTF-8 character.
export function decodeText(data: Uint8Array, final: boolean) {
  return Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, { stream: !final }),
    catch: () => new TypeError("Invalid UTF-8"),
  });
}
