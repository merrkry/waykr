import { Effect, Stream } from "effect";
import { asInputError, invalid } from "../execution/history.js";
import { OutputExpired } from "../execution/supervisor.js";
import type { NextOptions } from "../execution/consumer.js";
import type { ByteReader } from "../execution/io.js";
import type { OutputSource as Output } from "../execution/source.js";
import { inlineBytes } from "./backend.js";
import { nextUpdate } from "./executions.js";
import type { ProcessSpec, ProcessOptions } from "./executions.js";
import type { Host } from "../session.js";

const encoder = new TextEncoder();

function describe(id: number, stream: Output["stream"], history: ByteReader) {
  const { bytes, start, eof } = history.info();
  return { type: "output" as const, id, stream, byteLength: bytes, start, eof };
}

export function processTools(session: Host, parent?: number) {
  const snapshot = Effect.fnUntraced(function* (ref: Output) {
    const { until } = yield* session.output(ref);
    return { type: ref.type, id: ref.id, stream: ref.stream, until };
  });

  const read = Effect.fnUntraced(function* (
    ref: Output,
    offset: number = 0,
    limit: number = 65_536,
  ) {
    const { log, until, start } = yield* session.output(ref);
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
    return { data, next, eof: next === until && (ref.until !== undefined || log.info().eof) };
  });

  const readNext = Effect.fnUntraced(function* (
    ref: Output,
    offset: number,
    { waitMs, maxBytes = 65_536 }: NextOptions,
  ) {
    if (maxBytes < 1 || maxBytes > inlineBytes) {
      return yield* invalid("Invalid byte range");
    }
    const { log, until } = yield* session.output(ref);
    if (offset === until && ref.until === undefined && waitMs !== 0) {
      const ready = log.waitFor(offset);
      if (waitMs === undefined) {
        yield* ready;
      } else {
        yield* Effect.timeoutOption(ready, waitMs);
      }
    }
    return yield* read(ref, offset, maxBytes);
  });

  const spawn = Effect.fnUntraced(function* (
    { executable, args = [], stdin, cwd }: ProcessSpec,
    label: string = executable,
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
      feed = Stream.unwrap(Effect.mapError(session.source(stdin), asInputError));
    } else if (stdin) {
      feed = yield* session.source(stdin);
    }
    return yield* session.spawn({ executable, args, cwd, stdin: feed }, label, parent);
  });

  const start = (command: string, options: typeof ProcessOptions.Type = {}) =>
    spawn({ ...options, runtime: "process", executable: "bash", args: ["-c", command] }, command);

  const input = Effect.fnUntraced(function* (id: number) {
    const execution = yield* session.execution(id);
    if (execution.kind !== "process" || !execution.stdin) {
      return yield* invalid("stdin is closed");
    }
    return execution.stdin;
  });

  // Give short commands a chance to finish before consuming their first update.
  const initial = Effect.fnUntraced(function* (id: number, waitMs: number = 1000) {
    const { status } = yield* session.observe(id, { waitMs, maxBytes: 0 });
    const execution = yield* session.execution(id);
    if (execution.kind !== "process") {
      return yield* invalid("Expected a process execution");
    }
    const { start, bytes } = execution.combined.info();
    const complete = status === "succeeded" && !start && bytes <= inlineBytes;
    const { chunk, ...state } = yield* nextUpdate(session, id, {
      waitMs: 0,
      maxBytes: complete ? inlineBytes : 4096,
    });
    const excerpt =
      complete &&
      state.eof &&
      !state.lossy &&
      !state.omittedBytes &&
      Buffer.byteLength(chunk) === bytes
        ? { output: chunk }
        : { preview: chunk };
    return {
      ...state,
      stdout: describe(id, "stdout", execution.stdout),
      stderr: describe(id, "stderr", execution.stderr),
      combined: describe(id, "combined", execution.combined),
      ...excerpt,
    };
  });

  return {
    start,
    spawn,
    initial,
    readNext,
    cancel: session.cancel,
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
