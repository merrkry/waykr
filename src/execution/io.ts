import type { PlatformError, Stream } from "effect";
import type { History } from "./history.js";

export type ByteStream = Stream.Stream<Uint8Array, PlatformError.PlatformError>;
export type ByteReader = Pick<History, "info" | "read" | "readPage" | "waitFor" | "stream">;

export interface ByteWriter {
  write(bytes: Uint8Array): void;
  close(): void;
}
