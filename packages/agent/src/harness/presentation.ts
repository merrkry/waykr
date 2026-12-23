import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { estimateTextAndImageContentTokens } from "@earendil-works/pi-ai/utils/estimate";
import { Deferred } from "effect";
import type { ResultView } from "../execution/result.js";
import { parseJson } from "../json.js";
import { maxImageBytes } from "../image.js";

export interface Batch {
  observing: Map<number, number>;
  wake: Deferred.Deferred<void>;
  bytes: number;
  tokens: number;
  held: number;
  reserve: number;
  imageBytes: number;
  imageTokens: number;
}

const estimatedImageTokens = estimateTextAndImageContentTokens([
  { type: "image", mimeType: "image/png", data: "" },
]);

export const textBudget = 32 * 1024;
export const continuationBytes = 256;

// All parallel tool results in one model request share these limits. Keep
// space for each outstanding call to identify the work and explain how to resume.
export function newBatch(contextWindow: number, tokens: number, pending = 0): Batch {
  const bytes = Math.min(textBudget, Math.max(continuationBytes, tokens * 3));
  const reserve = pending ? Math.min(continuationBytes, Math.floor(bytes / pending)) : 0;
  return {
    observing: new Map(),
    wake: Deferred.makeUnsafe(),
    bytes,
    tokens,
    reserve,
    held: pending * reserve,
    imageBytes: maxImageBytes,
    imageTokens: Math.max(estimatedImageTokens, Math.floor(contextWindow / 4)),
  };
}

export function size(data: unknown) {
  return Buffer.byteLength(JSON.stringify(data));
}

// Count UTF-8 bytes after escaping a JSON string, excluding its two quotes.
export function prefix(text: string, budget: number, escape = true) {
  let end = 0;
  for (const char of text) {
    budget -=
      escape && (char <= "\u001f" || char === '"' || char === "\\")
        ? size(char) - 2
        : Buffer.byteLength(char);
    if (budget < 0) {
      break;
    }
    end += char.length;
  }
  return text.slice(0, end);
}

export interface Image {
  mimeType: string;
  data: Uint8Array;
}

export function continueWith(id: number) {
  return `return execution(${id}).observe()`;
}

export function modelOutput(batch: Batch) {
  const content: Array<TextContent | ImageContent> = [];
  let separator = 0;
  // A sibling can spend its reservation and then suspend to read an image.
  // Only protect what it still holds, even before its tool call has returned.
  let held = batch.reserve;
  const reserved = () => batch.held - held;
  const remaining = () => Math.max(0, batch.bytes - reserved() - separator);
  function cap(bytes: number) {
    const others = reserved();
    batch.bytes = Math.min(batch.bytes, bytes);
    batch.held = Math.min(batch.held, batch.bytes);
    held = batch.held - others;
  }
  function finish() {
    batch.held -= held;
    held = 0;
  }

  function text(value: string) {
    const part = { type: "text" as const, text: value };
    // Both Responses and Chat Completions join text blocks with LF.
    cap(batch.bytes - Buffer.byteLength(value) - separator);
    batch.tokens -= estimateTextAndImageContentTokens([part]);
    separator = 1;
    content.push(part);
  }

  function failure(message: string) {
    const budget = remaining();
    if (budget === 0 && content.length) {
      return;
    }
    text(
      Buffer.byteLength(message) <= budget
        ? message
        : prefix(message, budget - 3, false) + (budget >= 3 ? "…" : ""),
    );
  }

  // Never send broken JSON, including when a provider error or a long
  // execution chain leaves room for only a minimal continuation.
  function append<T extends { id: number }>(item: T) {
    const budget = remaining();
    const encoded = JSON.stringify(item);
    if (Buffer.byteLength(encoded) <= budget) {
      text(encoded);
      return;
    }
    const { id } = item;
    const fallback = JSON.stringify({ id, continueWith: continueWith(id) });
    if (fallback.length <= budget) {
      text(fallback);
    } else if (size({ id }) <= budget) {
      text(JSON.stringify({ id }));
    } else if (budget >= 2) {
      text("{}");
    } else if (!content.length) {
      text("");
    }
  }

  function result(payload: ResultView, id: number, field: "result" | "error", reserve = 0) {
    if (payload.type === "execution") {
      return append({ id, [field]: { executionId: payload.value } });
    }
    if (payload.type === "bytes") {
      return append({ id, [field]: { type: "result", id, byteLength: payload.byteLength } });
    }
    const { byteLength } = payload;
    const budget = remaining() - reserve;
    const value = payload.prefix(budget);
    if (byteLength + size({ id, [field]: { value: 0 } }) - 1 <= budget) {
      return append({ id, [field]: { value: parseJson(value) } });
    }
    const overhead = size({ id, [field]: { preview: "", byteLength } });
    return append({ id, [field]: { preview: prefix(value, budget - overhead), byteLength } });
  }

  function fitsImage(length: number, extraText = 0) {
    const keep = Math.ceil((reserved() + separator + extraText) / 3);
    return (
      length <= batch.imageBytes &&
      batch.imageTokens >= estimatedImageTokens &&
      batch.tokens >= estimatedImageTokens + keep
    );
  }

  function image({ data, mimeType }: Image) {
    batch.imageBytes -= data.length;
    batch.imageTokens -= estimatedImageTokens;
    batch.tokens -= estimatedImageTokens;
    cap(batch.tokens * 3);
    content.push({ type: "image", mimeType, data: Buffer.from(data).toString("base64") });
  }

  return { content, remaining, append, result, failure, fitsImage, image, finish };
}
export type ModelOutput = ReturnType<typeof modelOutput>;
