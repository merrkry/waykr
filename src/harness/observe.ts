import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { estimateTextAndImageContentTokens } from "@earendil-works/pi-ai/utils/estimate";
import { Cause, Deferred, Effect } from "effect";
import type { Schema } from "effect";
import type { Payload } from "../execution/result.js";
import { maxImageBytes, renderImage } from "../image.js";
import type { Runtime } from "../runtime.js";

export interface Batch {
  wake: Deferred.Deferred<void>;
  bytes: number;
  imageBytes: number;
  imageTokens: number;
}

const estimatedImageTokens = estimateTextAndImageContentTokens([
  { type: "image", mimeType: "image/png", data: "" },
]);

export function newBatch(contextWindow: number): Batch {
  return {
    wake: Deferred.makeUnsafe(),
    bytes: 32 * 1024,
    imageBytes: maxImageBytes,
    // Small compressed files still consume context when the model sees them.
    imageTokens: Math.max(estimatedImageTokens, Math.floor(contextWindow / 4)),
  };
}

function describe(error: unknown) {
  return error instanceof Error ? error.message || error.name : String(error);
}

// Only the model sees previews. A guest reading the same result gets the original value.
function present(payload: Payload, id: number, batch: Batch) {
  if (payload.type === "execution") {
    return { executionId: payload.value };
  }
  if (payload.type === "bytes") {
    return { type: "result", id, byteLength: payload.value.length };
  }
  const encoded = Buffer.from(JSON.stringify(payload.value));
  const size = Math.min(batch.bytes, 8192, encoded.length);
  batch.bytes -= size;
  if (size === encoded.length) {
    return { value: payload.value };
  }
  return {
    preview: new TextDecoder().decode(encoded.subarray(0, size), { stream: true }),
    byteLength: encoded.length,
  };
}

export function makeObserver(runtime: Runtime, imagesSupported: boolean) {
  const consumer = runtime.makeConsumer();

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
    const append = (data: unknown) => content.push({ type: "text", text: JSON.stringify(data) });
    const visited = new Set<number>();
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const wake = Deferred.await(batch.wake);
    let id = root;
    for (;;) {
      if (visited.has(id) || visited.size === 16) {
        append({
          id,
          error: visited.has(id) ? "Cyclic execution reference" : "Reference depth limit reached",
        });
        break;
      }
      visited.add(id);
      const waitMs = remaining();
      if (waitMs) {
        // Interrupt only the non-consuming wait. Read once after either branch wins.
        yield* Effect.raceFirst(
          runtime.observe(id, { waitMs, maxBytes: 0 }).pipe(Effect.ignore),
          wake,
        );
      }

      const resume = `return execution(${id})`;
      if (batch.bytes < 4) {
        const current = yield* Effect.result(runtime.observe(id, { maxBytes: 0 }));
        if (current._tag === "Failure") {
          append({ id, error: describe(current.failure) });
        } else {
          const { kind, status } = current.success;
          append({ id, kind, status, output: "Batch output limit reached", continueWith: resume });
        }
        break;
      }
      let available = Math.min(batch.bytes, 16_384);
      let finished = false;
      for (;;) {
        const page = yield* Effect.result(consumer.peek(id, available));
        if (page._tag === "Failure") {
          append({ id, error: describe(page.failure) });
          break;
        }
        const { item, commit, more, kind, status } = page.success;
        finished = status === "succeeded" || status === "failed";
        const { chunk, omittedBytes, lossy, reference, eof } = item;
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
        if (!commit()) {
          append({ id, kind, status, output: "Consumed by a concurrent observation" });
          break;
        }
        const size = Buffer.byteLength(chunk);
        batch.bytes = Math.max(0, batch.bytes - size);
        available = Math.min(available - size, batch.bytes);
        const readMore = more && available >= 4 && !loaded?.error;
        append({
          id,
          kind,
          status,
          continueWith: status === "running" || (!eof && !readMore) ? resume : undefined,
          chunk: chunk || undefined,
          omittedBytes: omittedBytes || undefined,
          lossy,
          eof,
          imageError: loaded?.error,
        });
        if (image) {
          batch.imageBytes -= image.data.length;
          batch.imageTokens -= estimatedImageTokens;
          content.push({
            type: "image",
            mimeType: image.mimeType,
            data: Buffer.from(image.data).toString("base64"),
          });
        }
        if (!readMore) {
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
        append({ id, error: present(outcome.error, id, batch) });
      }
      if (outcome.status === "succeeded") {
        append({ id, result: present(outcome.value, id, batch) });
        if (outcome.value.type === "execution") {
          id = outcome.value.value;
          continue;
        }
      }
      break;
    }
    return { content, details: { root, id } };
  });
}
