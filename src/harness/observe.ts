import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Deferred, Effect } from "effect";
import type { Payload } from "../execution/result.js";
import { renderImage } from "../image.js";
import type { Runtime } from "../runtime.js";

export interface Batch {
  wake: Deferred.Deferred<void>;
  bytes: number;
  images: number;
}

export function newBatch(): Batch {
  return { wake: Deferred.makeUnsafe(), bytes: 32 * 1024, images: 1 };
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

      if (batch.bytes < 4) {
        const current = yield* Effect.result(runtime.observe(id, { maxBytes: 0 }));
        if (current._tag === "Failure") {
          append({ id, error: describe(current.failure) });
        } else {
          append({
            id,
            status: current.success.status,
            kind: current.success.kind,
            output: "Batch output limit reached. Return this handle again to continue.",
          });
        }
        break;
      }
      const page = yield* Effect.result(
        consumer.next(id, { waitMs: 0, maxBytes: Math.min(batch.bytes, 16_384) }),
      );
      if (page._tag === "Failure") {
        append({ id, error: describe(page.failure) });
        break;
      }
      const { kind, status, chunk, omittedBytes, lossy, reference, eof } = page.success;
      batch.bytes = Math.max(0, batch.bytes - Buffer.byteLength(chunk));
      append({
        id,
        kind,
        status,
        continueWith: status === "running" ? `return execution(${id})` : undefined,
        chunk: chunk || undefined,
        omittedBytes: omittedBytes || undefined,
        lossy,
        eof,
      });

      if (reference) {
        if (!imagesSupported || !batch.images) {
          append({
            image: imagesSupported ? "Batch image limit reached" : "Model accepts text only",
            id,
          });
        } else {
          batch.images--;
          const image = yield* Effect.raceFirst(
            renderImage(runtime, reference).pipe(Effect.timeout(remaining()), Effect.result),
            Effect.as(wake, undefined),
          );
          if (!image || image._tag === "Failure") {
            append({ id, imageError: image ? describe(image.failure) : "Observation interrupted" });
          } else {
            content.push({
              type: "image",
              mimeType: image.success.mimeType,
              data: Buffer.from(image.success.data).toString("base64"),
            });
          }
        }
      }
      if (status === "running" || status === "cancelled") {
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
