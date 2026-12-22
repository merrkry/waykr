import { isUtf8 } from "node:buffer";
import { Effect } from "effect";
import type { Schema } from "effect";
import { invalid } from "../input.js";
import type { History } from "./history.js";

export type Output = Pick<History, "info" | "readPage" | "readTail" | "waitFor"> & {
  readonly stderr?: Output;
};

export interface ReadOptions {
  waitMs?: number;
  maxBytes?: number;
}

export type ContentPart =
  | { type: "text"; text: string; lossy?: true; stream?: "stdout" | "stderr" }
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

export type Position = number | readonly [stdout: number, stderr: number, preferError: boolean];

// A split process has no cross-pipe byte order. Alternate ready streams and
// leave an incomplete character in its own history even if the other is busy.
export function readDisplay(output: Output, position: Position, maxBytes: number, maxParts = 256) {
  const err = output.stderr;
  if (!err) {
    if (typeof position !== "number") {
      throw invalid("Invalid content cursor");
    }
    return readContent(output, position, maxBytes, maxParts);
  }
  const [outPos, errPos, preferError] =
    typeof position === "number" ? ([position, 0, false] as const) : position;
  for (const error of [preferError, !preferError]) {
    const source = error ? err : output;
    const offset = error ? errPos : outPos;
    const page = readContent(source, offset, maxBytes, maxParts);
    if (page.next !== offset) {
      const other = (error ? output : err).info();
      const next: Position = error ? [outPos, page.next, false] : [page.next, errPos, true];
      const stream = error ? ("stderr" as const) : ("stdout" as const);
      const parts = page.parts.map((part) => ({ ...part, stream }));
      return {
        ...page,
        parts,
        next,
        eof: page.eof && other.eof && other.bytes === (error ? outPos : errPos),
      };
    }
  }
  const out = output.info();
  const error = err.info();
  return {
    parts: [],
    next: position,
    omittedBytes: 0,
    eof: out.eof && error.eof && outPos === out.bytes && errPos === error.bytes,
  };
}

export function waitForOutput(output: Output) {
  const out = output.info();
  const err = output.stderr?.info();
  if (!output.stderr || !err || err.eof) {
    return output.waitFor(out.bytes);
  }
  const stderr = output.stderr.waitFor(err.bytes);
  return out.eof ? stderr : Effect.raceFirst(output.waitFor(out.bytes), stderr);
}

export function makeOutputConsumer() {
  // Entries own their output. A consumer must not keep released executions alive.
  const positions = new WeakMap<Output, Position>();
  return function peek(output: Output, maxBytes: number) {
    const offset = positions.get(output) ?? 0;
    const { parts, next, omittedBytes, eof } = readDisplay(output, offset, maxBytes, 1);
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
      more:
        next !== offset &&
        (typeof next === "number"
          ? next < output.info().bytes
          : next[0] < output.info().bytes || next[1] < (output.stderr?.info().bytes ?? 0)),
    };
  };
}
