import { Cause, Deferred, Effect } from "effect";
import type { Schema } from "effect";
import { makeOutputConsumer } from "../execution/consumer.js";
import type { StoredResult } from "../execution/result.js";
import { asInputError } from "../input.js";
import { maxImageBytes, renderImage } from "../image.js";
import type { Runtime } from "../runtime.js";
import { continuationBytes, modelOutput, prefix, size, textBudget } from "./presentation.js";
import type { Batch, ModelOutput } from "./presentation.js";

const referenceLimit = 4;

function describe(error: unknown) {
  return error instanceof Error ? error.message || error.name : String(error);
}

export function makeObserver(runtime: Runtime, imagesSupported: boolean | (() => boolean)) {
  const supportsImages =
    typeof imagesSupported === "function" ? imagesSupported : () => imagesSupported;
  const consumer = makeOutputConsumer();
  const peek = Effect.fnUntraced(function* (id: number, maxBytes: number) {
    const { output } = yield* runtime.execution(id);
    const state = yield* runtime.status(id);
    const page = yield* Effect.try({ try: () => consumer(output, maxBytes), catch: asInputError });
    return { ...state, ...page };
  });

  const loadImage = Effect.fnUntraced(function* (
    reference: Schema.JsonObject | Uint8Array,
    output: ModelOutput,
    batch: Batch,
    waitMs: number,
  ) {
    if (!supportsImages()) {
      return { error: "Model accepts text only" };
    }
    if (!output.fitsImage(1, continuationBytes)) {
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

  // Returned images have a model cursor just like streamed output. A later
  // result() still receives every image, including ones already shown.
  const positions = new WeakMap<StoredResult, number>();
  const showResult = Effect.fnUntraced(function* (
    stored: StoredResult,
    id: number,
    batch: Batch,
    output: ModelOutput,
    remaining: () => number,
  ) {
    const { view, images } = stored;
    if (!view) {
      return;
    }
    const field = stored.status === "failed" ? "error" : "result";
    if (!images) {
      output.result(view, id, field);
      return view.type === "execution" && field === "result" ? view.value : undefined;
    }
    const position = () => positions.get(stored) ?? 0;
    if (position() === images.count) {
      output.result(view, id, field);
      return;
    }
    // A continuation should not spend the text allowance repeating a large
    // JSON preview while there are still images to deliver.
    if (!positions.has(stored)) {
      output.result(view, id, field, 2 * continuationBytes);
      positions.set(stored, 0);
    }
    if (!supportsImages()) {
      output.append({ id, imageError: "Model accepts text only", images: images.count });
      positions.set(stored, images.count);
      return;
    }
    for (const [i, source] of images.sources().entries()) {
      if (i < position()) {
        continue;
      }
      const defer = (reason: string) =>
        output.append({
          id,
          image: i,
          deferred: reason,
          continueWith: `return execution(${id})`,
        });
      if (output.remaining() < continuationBytes) {
        defer("Batch output limit reached");
        return;
      }
      if (source.type === "inline") {
        if (source.length > maxImageBytes) {
          output.append({ id, image: i, imageError: "Image exceeds 4 MiB" });
          positions.set(stored, i + 1);
          continue;
        }
        if (!output.fitsImage(source.length, continuationBytes)) {
          defer("Batch image budget reached");
          return;
        }
      }
      const reference =
        source.type === "inline"
          ? images.read(source.offset, source.length)
          : { type: "image", source };
      const loaded = yield* loadImage(reference, output, batch, remaining());
      if (position() !== i) {
        return;
      }
      if (output.remaining() < continuationBytes) {
        defer("Batch output limit reached");
        return;
      }
      if (
        loaded.deferred !== undefined ||
        (loaded.image && !output.fitsImage(loaded.image.data.length, continuationBytes))
      ) {
        defer(loaded.deferred ?? "Batch image budget reached");
        return;
      }
      if (loaded.image) {
        output.append({ id, image: i, mimeType: loaded.image.mimeType });
        output.image(loaded.image);
      } else {
        output.append({ id, image: i, imageError: prefix(loaded.error, continuationBytes - 80) });
      }
      positions.set(stored, i + 1);
    }
  });

  return Effect.fnUntraced(function* (
    root: number,
    deadline: number,
    batch: Batch,
    output: ModelOutput = modelOutput(batch),
  ) {
    const { append, content } = output;
    const visited = new Set<number>();
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const wake = Deferred.await(batch.wake);
    let id = root;
    let timedOut = false;
    let woken = false;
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
          const outcome = yield* Effect.raceFirst(
            runtime.observe(id, { waitMs, maxBytes: 0 }).pipe(Effect.ignore, Effect.as("done")),
            Effect.as(wake, "wake"),
          );
          if (outcome === "wake") {
            woken = true;
          }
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
        if (output.remaining() <= continuationBytes) {
          defer();
          break;
        }
        const loaded = reference
          ? yield* loadImage(reference, output, batch, remaining())
          : undefined;
        const image = loaded?.image;
        // Other tool calls share the batch and may finish during this read.
        const overBudget = image && !output.fitsImage(image.data.length, 2 * continuationBytes);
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
        const budget = output.remaining() - continuationBytes;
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
        // Show live work and retained replies once per observation. Never
        // displace output or its continuation to make room for references.
        if (kind === "quickjs" && !readMore) {
          const linked = { ...update, ...runtime.references(id, referenceLimit) };
          const bytes = size(linked);
          const fits =
            bytes <= budget &&
            (!image || output.fitsImage(image.data.length, bytes + continuationBytes));
          append(fits ? linked : update);
        } else {
          append(update);
        }
        if (image) {
          output.image(image);
        }
        if (!readMore) {
          finished = status === "succeeded" || status === "failed";
          if (status === "running" && !woken && remaining() === 0) {
            timedOut = true;
          }
          break;
        }
      }
      if (!finished) {
        break;
      }
      const result = yield* Effect.result(runtime.storedResult(id));
      if (result._tag === "Failure") {
        append({ id, error: describe(result.failure) });
        break;
      }
      const next = yield* showResult(result.success, id, batch, output, remaining);
      if (next === undefined) {
        break;
      }
      id = next;
    }
    return { content, executionId: id, timedOut, woken };
  });
}
