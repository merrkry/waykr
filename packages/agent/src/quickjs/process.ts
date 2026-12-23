import { Clock, Effect, Option, Predicate, Stream } from "effect";
import { asInputError, invalid } from "../input.js";
import { decodeText } from "../execution/io.js";
import { OutputExpired } from "../execution/supervisor.js";
import type { ReadOptions } from "../execution/consumer.js";
import type { OutputSource as Output, ByteSource } from "../execution/source.js";
import { inlineBytes } from "./backend.js";
import type { ProcessSpec, BashOptions, InlineBytes } from "./executions.js";
import type { Host } from "../runtime.js";

type Cursor = number | { offset: number; stamp: string };

const encoder = new TextEncoder();

export function decodeInput(chunk: string | typeof InlineBytes.Type) {
  if (typeof chunk === "string") {
    if (!chunk.isWellFormed()) {
      return invalid("Expected well-formed Unicode");
    }
    return encoder.encode(chunk);
  }
  const bytes = Buffer.from(chunk.base64, "base64");
  return bytes.toString("base64") === chunk.base64 ? bytes : invalid("Invalid byte input");
}

export function processTools(runtime: Host, parentId?: number) {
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
    const current = log.info();
    const eof = ref.type === "snapshot" ? next === until : next === current.bytes && current.eof;
    return { data, next, eof };
  });

  const readPage = Effect.fnUntraced(function* (
    ref: ByteSource,
    position: Cursor,
    maxBytes: number,
    waitMs: number | undefined,
  ) {
    const offset = typeof position === "number" ? position : position.offset;
    if (ref.type === "file") {
      const expected = typeof position === "number" ? undefined : position.stamp;
      return yield* runtime.pageFile(ref.path, offset, maxBytes, expected);
    }
    if (typeof position !== "number") {
      return yield* invalid("Expected a numeric offset");
    }
    if (ref.type === "result") {
      const request = runtime.resultSource(ref.id, parentId);
      const ready =
        waitMs === undefined
          ? Option.some(yield* request)
          : yield* Effect.timeoutOption(request, waitMs);
      if (Option.isNone(ready)) {
        return undefined;
      }
      const stored = ready.value;
      if (offset > stored.size) {
        return yield* invalid("Invalid byte range");
      }
      const data = stored.read(offset, maxBytes);
      const next = offset + data.length;
      return { data, next, eof: next === stored.size };
    }
    if (ref.type === "attachment" || ref.type === "reply" || ref.type === "publication") {
      return yield* runtime.readRetained(ref, offset, maxBytes, parentId);
    }
    return yield* read(ref, offset, maxBytes);
  });

  const readNext = Effect.fnUntraced(function* (
    ref: ByteSource,
    position: Cursor,
    { waitMs, maxBytes = 65_536 }: ReadOptions,
    format: "bytes" | "text",
  ) {
    if (maxBytes < 1 || maxBytes > inlineBytes) {
      return yield* invalid("Invalid byte range");
    }
    const offset = typeof position === "number" ? position : position.offset;
    const deadline = waitMs === undefined ? undefined : (yield* Clock.currentTimeMillis) + waitMs;
    for (;;) {
      const page = yield* readPage(ref, position, maxBytes, waitMs);
      if (!page) {
        return undefined;
      }
      const data =
        format === "bytes"
          ? page.data
          : yield* decodeText(page.data, page.eof && (ref.type !== "snapshot" || ref.eof));
      if (data.length || page.eof) {
        const end = offset + Buffer.byteLength(data);
        return { data, next: "stamp" in page ? { offset: end, stamp: page.stamp } : end };
      }
      if (page.data.length === maxBytes) {
        return yield* invalid("Increase maxBytes to fit a UTF-8 character");
      }
      if (ref.type !== "output" || waitMs === 0) {
        return undefined;
      }
      // Wait past any partial character, then read again at its first byte.
      const { log } = yield* runtime.output(ref);
      const ready = log.waitFor(offset + page.data.length);
      if (deadline === undefined) {
        yield* ready;
      } else {
        const remaining = deadline - (yield* Clock.currentTimeMillis);
        if (remaining <= 0 || Option.isNone(yield* Effect.timeoutOption(ready, remaining))) {
          return undefined;
        }
      }
    }
  });

  const spawn = Effect.fnUntraced(function* (
    { executable, args = [], stdin, cwd, label }: ProcessSpec,
    preview: string = executable,
    merged: boolean = false,
  ) {
    let feed;
    if (typeof stdin === "string" || stdin?.type === "inline") {
      const encoded = decodeInput(stdin);
      if (!Predicate.isUint8Array(encoded)) {
        return yield* encoded;
      }
      if (encoded.length > inlineBytes) {
        return yield* invalid("Inline stdin exceeds 1 MiB");
      }
      feed = Stream.make(encoded);
    } else if (stdin?.type === "interactive") {
      feed = "interactive" as const;
    } else if (stdin?.type === "result") {
      // A child can consume its launching program's future result. Passing
      // that same id as the caller would reject the stream as a self-wait.
      const caller = stdin.id === parentId ? undefined : parentId;
      feed = Stream.unwrap(Effect.mapError(runtime.source(stdin, caller), asInputError));
    } else if (stdin) {
      feed = yield* runtime.source(stdin, parentId);
    }
    return yield* runtime.spawn(
      { executable, args, cwd, stdin: feed, merged },
      { preview, parentId, label },
    );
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
    write: Effect.fnUntraced(function* (
      id: number,
      chunk: string | typeof InlineBytes.Type,
      last?: boolean,
    ) {
      const bytes = decodeInput(chunk);
      if (!Predicate.isUint8Array(bytes)) {
        return yield* bytes;
      }
      const stdin = yield* input(id);
      return yield* stdin.write(bytes, last);
    }),
    close: (id: number) => Effect.flatMap(input(id), (stdin) => stdin.close),
  };
}
