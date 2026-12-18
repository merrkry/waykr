import type { Schema } from "effect";
import { invalid } from "./history.js";
import type { History } from "./history.js";

export type Output = Pick<History, "info" | "readPage" | "waitFor">;

export interface NextOptions {
  waitMs?: number;
  maxBytes?: number;
}

export interface Update {
  chunk: string;
  omittedBytes: number;
  eof: boolean;
  reference?: Schema.JsonObject;
  lossy?: true;
}

// The byte after the last complete UTF-8 character is the next cursor.
// Leave unfinished characters in the history so a later call can decode them.
function update(output: Output, offset: number, maxBytes: number) {
  const { start, bytes, eof } = output.info();
  const from = Math.max(start, offset);
  const { data, next, reference } = output.readPage(from, maxBytes);
  const end = eof && next === bytes;
  const item: Update = { chunk: "", omittedBytes: from - offset, eof: end };
  if (reference) {
    item.reference = reference;
    return { item, next };
  }
  try {
    item.chunk = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, {
      stream: !end,
    });
  } catch {
    // Binary process output is available in full through a byte reader.
    item.chunk = new TextDecoder("utf-8", { ignoreBOM: true }).decode(data);
    item.lossy = true;
    return { item, next };
  }
  const consumed = Buffer.byteLength(item.chunk);
  if (!consumed && data.length === maxBytes) {
    throw invalid("Increase maxBytes to fit a UTF-8 character");
  }
  return { item, next: from + consumed };
}

export function makeOutputConsumer() {
  // Entries own their output. A consumer must not keep released executions alive.
  const positions = new WeakMap<Output, number>();
  return function peek(output: Output, maxBytes: number) {
    const offset = positions.get(output) ?? 0;
    const { item, next } = update(output, offset, maxBytes);
    // Rendering a reference may suspend. Only one concurrent observation
    // can claim the page, and a deferred image stays at the same position.
    function commit() {
      if ((positions.get(output) ?? 0) !== offset) {
        return false;
      }
      positions.set(output, next);
      return true;
    }
    return { item, commit, more: next > offset && next < output.info().bytes };
  };
}
