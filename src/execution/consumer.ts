import { isUtf8 } from "node:buffer";
import type { Schema } from "effect";
import { invalid } from "./history.js";
import type { History } from "./history.js";

export type Output = Pick<History, "info" | "readPage" | "waitFor">;

export interface ReadOptions {
  waitMs?: number;
  maxBytes?: number;
}

export type ContentPart =
  | { type: "text"; text: string; lossy?: true }
  | { type: "reference"; reference: Schema.JsonObject };

// A replacement character can occupy a different number of bytes from its
// input. Count the original bytes, leaving any unfinished suffix for later.
function decode(data: Uint8Array, end: boolean) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const text = decoder.decode(data, { stream: !end });
  let used = data.length;
  if (!end && decoder.decode()) {
    // Flushing emitted a replacement for an incomplete character.
    do {
      used--;
    } while (((data[used] ?? 0) & 0xc0) === 0x80);
  }
  const lossy = text.includes("\uFFFD") && !isUtf8(data.subarray(0, used));
  return { text, used, lossy };
}

// Read a prefix without moving any reader. The budget counts retained bytes,
// including each encoded reference. The renderer can request just one part
// when it needs to decide whether to accept that part before reading further.
export function readContent(output: Output, offset: number, maxBytes: number, maxParts = 256) {
  const { start, bytes, eof } = output.info();
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > bytes ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    !Number.isSafeInteger(maxParts) ||
    maxParts < 1
  ) {
    throw invalid("Invalid content range");
  }
  const from = Math.max(start, offset);
  const parts: Array<ContentPart> = [];
  let next = from;
  while (next < bytes && parts.length < maxParts) {
    const remaining = maxBytes - (next - from);
    if (!remaining) {
      break;
    }
    const page = output.readPage(next, remaining, parts.length > 0);
    if (page.reference) {
      parts.push({ type: "reference", reference: page.reference });
      next = page.next;
      continue;
    }
    if (!page.data.length) {
      break;
    }
    // A short text page before a reference also ends the UTF-8 sequence.
    const end = page.next === bytes ? eof : page.data.length < remaining;
    const { text, used, lossy } = decode(page.data, end);
    if (text) {
      parts.push({ type: "text", text, ...(lossy && { lossy: true as const }) });
    }
    next += used;
    if (used < page.data.length) {
      if (!parts.length && page.data.length === remaining) {
        throw invalid("Increase maxBytes to fit a UTF-8 character");
      }
      break;
    }
  }
  return { parts, omittedBytes: from - offset, next, eof: eof && next === bytes };
}

export function makeOutputConsumer() {
  // Entries own their output. A consumer must not keep released executions alive.
  const positions = new WeakMap<Output, number>();
  return function peek(output: Output, maxBytes: number) {
    const offset = positions.get(output) ?? 0;
    const { parts, next, omittedBytes, eof } = readContent(output, offset, maxBytes, 1);
    // Rendering a reference may suspend. Only one concurrent observation
    // can claim the part, and a deferred image stays at the same position.
    function commit() {
      if ((positions.get(output) ?? 0) !== offset) {
        return false;
      }
      positions.set(output, next);
      return true;
    }
    return {
      part: parts[0],
      omittedBytes,
      eof,
      commit,
      more: next > offset && next < output.info().bytes,
    };
  };
}
