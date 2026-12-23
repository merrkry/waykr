import { Data } from "effect";
import type { Schema } from "effect";

import { invalid } from "../input.js";
import { fixedBytes, fixedOutput } from "./history.js";
import type { makeHistory } from "./history.js";
import type { McpSource } from "./source.js";

export class AttachmentExpired extends Data.TaggedError("AttachmentExpired")<{
  id: number;
}> {
  override get message() {
    return `Reply of execution ${this.id} expired`;
  }
}

export type Part =
  | { type: "text"; text: string }
  | { type: "reference"; reference: Record<string, Schema.Json>; data?: Uint8Array };

// A completed reply, its ordered view and the bytes referenced by that view
// expire together. Copy producer bytes once and return private slices to readers.
export function retainReply(
  id: number,
  history: ReturnType<typeof makeHistory>,
  data: Uint8Array,
  content: Iterable<Part>,
  evict: () => void,
) {
  const parts: Array<ReturnType<typeof fixedBytes>> = [];
  let size = data.byteLength;
  const blocks: Array<string | Schema.JsonObject> = [];
  for (const block of content) {
    if (block.type === "text") {
      blocks.push(block.text);
    } else if (block.data) {
      const source = { type: "attachment", id, part: parts.length };
      size += block.data.byteLength;
      parts.push(fixedBytes(block.data));
      blocks.push({ ...block.reference, source });
    } else {
      blocks.push(block.reference);
    }
  }
  const output = fixedOutput(blocks);
  size += output.info().bytes;
  const reply = fixedBytes(data);
  function read(ref: McpSource, offset: number, limit: number) {
    const page = ref.type === "reply" ? reply : parts[ref.part];
    if (!page) {
      throw invalid("Invalid attachment");
    }
    return page(offset, limit);
  }
  const dispose = history.reserveRecord(size, evict);
  return { output, read, dispose };
}
