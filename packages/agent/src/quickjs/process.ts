import { Clock, Effect, Stream } from "effect";
import { asInputError, invalid } from "../input.js";
import { decodeText } from "../execution/io.js";
import { OutputExpired } from "../execution/supervisor.js";
import type { ReadOptions } from "../execution/consumer.js";
import type { OutputSource as Output, RetainedSource } from "../execution/source.js";
import { inlineBytes } from "./backend.js";
import type { ProcessSpec, BashOptions } from "./executions.js";
import type { Host } from "../runtime.js";

const encoder = new TextEncoder();

export function processTools(runtime: Host, parent?: number) {
  const snapshot = Effect.fnUntraced(function* (ref: Extract<Output, { type: "output" }>) {
    const { until, eof } = yield* runtime.output(ref);
    return { ...ref, type: "snapshot" as const, until, eof };
  });

  const read = Effect.fnUntraced(function* (
    ref: Output,
    offset: number = 0,
    limit: number = 65_536,
  ) {
    const { log, until, start } = yield* runtime.output(ref);
    if (offset < start) {
      return yield* new OutputExpired({ id: ref.id, offset, start });
    }
    if (limit < 1 || limit > inlineBytes || offset > until) {
      return yield* invalid("Invalid byte range");
    }
    const data = yield* Effect.try({
      try: () => log.read(offset, Math.min(limit, until - offset)),
      catch: asInputError,
    });
    const next = offset + data.length;
    return { data, next, eof: next === until && (ref.type === "snapshot" || log.info().eof) };
  });

  const readNext = Effect.fnUntraced(function* (
    ref: Output | RetainedSource,
    offset: number,
    { waitMs, maxBytes = 65_536 }: ReadOptions,
    format: "bytes" | "text",
  ) {
    if (maxBytes < 1 || maxBytes > inlineBytes) {
      return yield* invalid("Invalid byte range");
    }
    const deadline = waitMs === undefined ? undefined : (yield* Clock.currentTimeMillis) + waitMs;
    for (;;) {
      const page =
        ref.type === "output" || ref.type === "snapshot"
          ? yield* read(ref, offset, maxBytes)
          : yield* runtime.readAttachment(ref, offset, maxBytes);
      if (format === "bytes") {
        if (page.data.length || page.eof) {
          return page;
        }
      } else {
        const data = yield* decodeText(page.data, page.eof && (ref.type !== "snapshot" || ref.eof));
        if (data || page.eof) {
          return { data, next: offset + encoder.encode(data).length, eof: page.eof };
        }
        if (page.data.length === maxBytes) {
          return yield* invalid("Increase maxBytes to fit a UTF-8 character");
        }
      }
      const pending = { data: "", next: offset, eof: false };
      if (ref.type !== "output" || waitMs === 0) {
        return pending;
      }
      // Wait beyond the incomplete suffix, but re-read from its first byte.
      const { log } = yield* runtime.output(ref);
      const ready = log.waitFor(page.next);
      if (deadline === undefined) {
        yield* ready;
      } else {
        const remaining = deadline - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) {
          return pending;
        }
        yield* Effect.timeoutOption(ready, remaining);
      }
    }
  });

  const spawn = Effect.fnUntraced(function* (
    { executable, args = [], stdin, cwd }: ProcessSpec,
    label: string = executable,
    merged: boolean = false,
  ) {
    let feed;
    if (typeof stdin === "string") {
      const encoded = encoder.encode(stdin);
      if (encoded.length > inlineBytes) {
        return yield* invalid("Inline stdin exceeds 1 MiB");
      }
      feed = Stream.make(encoded);
    } else if (stdin?.type === "interactive") {
      feed = "interactive" as const;
    } else if (stdin?.type === "result") {
      // The process can start before its input producer publishes a result.
      feed = Stream.unwrap(Effect.mapError(runtime.source(stdin), asInputError));
    } else if (stdin) {
      feed = yield* runtime.source(stdin);
    }
    return yield* runtime.spawn({ executable, args, cwd, stdin: feed, merged }, label, parent);
  });

  const start = (command: string, { stderr, ...options }: typeof BashOptions.Type = {}) =>
    spawn(
      {
        ...options,
        runtime: "process",
        executable: "bash",
        args: ["-c", "--", command],
      },
      command,
      stderr !== "separate",
    );

  const input = Effect.fnUntraced(function* (id: number) {
    const execution = yield* runtime.execution(id);
    if (execution.kind !== "process" || !execution.stdin) {
      return yield* invalid("stdin is closed");
    }
    return execution.stdin;
  });

  return {
    start,
    spawn,
    readNext,
    read,
    snapshot,
    write: (id: number, text: string) =>
      Effect.flatMap(input(id), (stdin) =>
        Effect.try({ try: () => stdin.write(encoder.encode(text)), catch: asInputError }),
      ),
    close: (id: number) =>
      Effect.flatMap(input(id), (stdin) =>
        Effect.try({ try: () => stdin.close(), catch: asInputError }),
      ),
  };
}
