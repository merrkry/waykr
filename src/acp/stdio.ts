import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2";

export function stdio(input: Readable, output: Writable) {
  // Node's and lib.dom's BYOB reader types disagree. Both ends use byte streams.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const bytes = Readable.toWeb(input) as ReadableStream<Uint8Array>;
  return ndJsonStream(Writable.toWeb(output), bytes);
}
