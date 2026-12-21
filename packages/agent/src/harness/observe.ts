import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { estimateTextAndImageContentTokens } from "@earendil-works/pi-ai/utils/estimate";
import { Cause, Deferred, Effect } from "effect";
import type { Schema } from "effect";
import { makeOutputConsumer } from "../execution/consumer.js";
import { asInputError } from "../input.js";
import type { Payload } from "../execution/result.js";
import { maxImageBytes, renderImage } from "../image.js";
import type { Runtime } from "../runtime.js";

export interface Batch {
  observing: Map<number, number>;
  wake: Deferred.Deferred<void>;
  bytes: number;
  pending: number;
  imageBytes: number;
  imageTokens: number;
}

const estimatedImageTokens = estimateTextAndImageContentTokens([
  { type: "image", mimeType: "image/png", data: "" },
]);

const textBudget = 32 * 1024;
// Leave enough room to identify each outstanding call and tell the model how
// to resume it. A batch with more calls than fit still needs one reply per ID.
const continuationBytes = 256;

export function availableBytes(batch: Batch) {
  return batch.bytes - Math.max(0, batch.pending - 1) * continuationBytes;
}

export function newBatch(contextWindow: number, tokens: number, pending = 0): Batch {
  return {
    observing: new Map(),
    wake: Deferred.makeUnsafe(),
    bytes: Math.min(textBudget, Math.max(continuationBytes, tokens * 3)),
    pending,
    imageBytes: maxImageBytes,
    // Small compressed files still consume context when the model sees them.
    imageTokens: Math.min(tokens, Math.max(estimatedImageTokens, Math.floor(contextWindow / 4))),
  };
}

function describe(error: unknown) {
  return error instanceof Error ? error.message || error.name : String(error);
}

function size(data: unknown) {
  return Buffer.byteLength(JSON.stringify(data));
}

// Count UTF-8 bytes after escaping a JSON string, excluding its two quotes.
function prefix(text: string, budget: number) {
  let end = 0;
  for (const char of text) {
    budget -=
      char <= "\u001f" || char === '"' || char === "\\" ? size(char) - 2 : Buffer.byteLength(char);
    if (budget < 0) {
      break;
    }
    end += char.length;
  }
  return text.slice(0, end);
}

// Only the model sees previews. A guest reading the same result gets the original value.
function present(payload: Payload, id: number, field: "result" | "error", budget: number) {
  if (payload.type === "execution") {
    return { id, [field]: { executionId: payload.value } };
  }
  if (payload.type === "bytes") {
    return { id, [field]: { type: "result", id, byteLength: payload.value.length } };
  }
  const value = JSON.stringify(payload.value);
  const byteLength = Buffer.byteLength(value);
  if (byteLength + size({ id, [field]: { value: 0 } }) - 1 <= budget) {
    return { id, [field]: { value: payload.value } };
  }
  const overhead = size({ id, [field]: { preview: "", byteLength } });
  return { id, [field]: { preview: prefix(value, budget - overhead), byteLength } };
}

export function makeObserver(runtime: Runtime, imagesSupported: boolean) {
  const consumer = makeOutputConsumer();
  const peek = Effect.fnUntraced(function* (id: number, maxBytes: number) {
    const { output } = yield* runtime.execution(id);
    const state = yield* runtime.status(id);
    const page = yield* Effect.try({ try: () => consumer(output, maxBytes), catch: asInputError });
    return { ...state, ...page };
  });

  const loadImage = Effect.fnUntraced(function* (
    reference: Schema.JsonObject,
    batch: Batch,
    waitMs: number,
  ) {
    if (!imagesSupported) {
      return { error: "Model accepts text only" };
    }
    if (!batch.imageBytes || batch.imageTokens < estimatedImageTokens) {
      return { deferred: "Batch image budget reached" };
    }
    const image = yield* Effect.raceFirst(
      renderImage(runtime, reference).pipe(Effect.timeout(waitMs), Effect.result),
      Effect.as(Deferred.await(batch.wake), undefined),
    );
    if (!image || (image._tag === "Failure" && Cause.isTimeoutError(image.failure))) {
      return { deferred: "Observation interrupted" };
    }
    if (image._tag === "Failure") {
      return { error: describe(image.failure) };
    }
    return { image: image.success };
  });

  return Effect.fnUntraced(function* (root: number, deadline: number, batch: Batch) {
    const content: Array<TextContent | ImageContent> = [];
    const append = (data: unknown) => {
      const text = JSON.stringify(data);
      batch.bytes -= Buffer.byteLength(text);
      batch.imageTokens -= estimateTextAndImageContentTokens([{ type: "text", text }]);
      content.push({ type: "text", text });
    };
    const visited = new Set<number>();
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const wake = Deferred.await(batch.wake);
    let id = root;
    for (;;) {
      if (visited.has(id)) {
        append({
          id,
          error: "Cyclic execution reference",
        });
        break;
      }
      visited.add(id);
      const waitMs = remaining();
      if (waitMs) {
        // Interrupt only the non-consuming wait. Read once after either branch wins.
        const count = () => batch.observing.get(id) ?? 0;
        batch.observing.set(id, count() + 1);
        try {
          yield* Effect.raceFirst(
            runtime.observe(id, { waitMs, maxBytes: 0 }).pipe(Effect.ignore),
            wake,
          );
        } finally {
          if (count() === 1) {
            batch.observing.delete(id);
          } else {
            batch.observing.set(id, count() - 1);
          }
        }
      }

      const resume = `return execution(${id})`;
      let pageBytes = textBudget;
      let finished = false;
      for (;;) {
        const page = yield* Effect.result(peek(id, pageBytes));
        if (page._tag === "Failure") {
          append({ id, error: describe(page.failure) });
          break;
        }
        const { part, omittedBytes, eof, commit, more, kind, status } = page.success;
        const chunk = part?.type === "text" ? part.text : "";
        const lossy = part?.type === "text" ? part.lossy : undefined;
        const reference = part?.type === "reference" ? part.reference : undefined;
        const defer = () =>
          append({ id, kind, status, output: "Batch output limit reached", continueWith: resume });
        if (availableBytes(batch) <= continuationBytes) {
          defer();
          break;
        }
        const loaded = reference ? yield* loadImage(reference, batch, remaining()) : undefined;
        const image = loaded?.image;
        // Other tool calls share the batch and may finish during this read.
        const overBudget =
          image &&
          (image.data.length > batch.imageBytes || batch.imageTokens < estimatedImageTokens);
        if (loaded?.deferred || overBudget) {
          append({
            id,
            kind,
            status,
            image: loaded?.deferred ?? "Batch image budget reached",
            continueWith: resume,
          });
          break;
        }
        const readMore = more && pageBytes === textBudget && !loaded?.error;
        const update = {
          id,
          kind,
          status,
          continueWith: status === "running" || (!eof && !readMore) ? resume : undefined,
          chunk: chunk || undefined,
          stream: part?.type === "text" ? part.stream : undefined,
          omittedBytes: omittedBytes || undefined,
          lossy,
          eof,
          imageError: loaded?.error,
        };
        // Size the actual model-facing JSON before advancing the cursor. Keep
        // space for the result or a continuation even if this page fills it.
        const budget = availableBytes(batch) - continuationBytes;
        if (loaded?.error && size(update) > budget) {
          const overhead = size({ ...update, imageError: "…" });
          update.imageError = prefix(loaded.error, budget - overhead) + "…";
        }
        if (size(update) > budget) {
          const overhead = size({ ...update, chunk: "", continueWith: resume, eof: false });
          const next = lossy
            ? Math.floor(pageBytes / 2)
            : Buffer.byteLength(prefix(chunk, budget - overhead));
          if (next > 0 && next < pageBytes) {
            pageBytes = next;
            continue;
          }
          defer();
          break;
        }
        if (!commit()) {
          append({ id, kind, status, output: "Consumed by a concurrent observation" });
          break;
        }
        append(update);
        if (image) {
          batch.imageBytes -= image.data.length;
          batch.imageTokens -= estimatedImageTokens;
          batch.bytes = Math.min(batch.bytes, batch.imageTokens * 3);
          content.push({
            type: "image",
            mimeType: image.mimeType,
            data: Buffer.from(image.data).toString("base64"),
          });
        }
        if (!readMore) {
          finished = status === "succeeded" || status === "failed";
          break;
        }
      }
      if (!finished) {
        break;
      }
      const result = yield* Effect.result(runtime.result(id));
      if (result._tag === "Failure") {
        append({ id, error: describe(result.failure) });
        break;
      }
      const outcome = result.success;
      if (outcome.status === "failed") {
        append(present(outcome.error, id, "error", availableBytes(batch)));
      }
      if (outcome.status === "succeeded") {
        append(present(outcome.value, id, "result", availableBytes(batch)));
        if (outcome.value.type === "execution") {
          id = outcome.value.value;
          continue;
        }
      }
      break;
    }
    return { content, executionId: id };
  });
}
