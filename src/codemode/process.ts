import { Effect, FileSystem, Stream } from "effect";
import { Base64 } from "effect/encoding";
import { asInputError, invalid } from "../execution/history.js";
import type { ByteReader } from "../execution/io.js";
import { imageMimeType } from "../image.js";
import type { Session } from "../session.js";

interface Output {
  type: "output";
  id: number;
  stream: "stdout" | "stderr";
  until?: number;
}

type Source = Output | { type: "file"; path: string };
interface BashOptions {
  cwd?: string;
  stdin?: string | Source | { type: "interactive" };
}

const encoder = new TextEncoder();
const inlineBytes = 1024 * 1024;

function describe(id: number, stream: Output["stream"], history: ByteReader) {
  return { type: "output" as const, id, stream, ...history.info() };
}

function excerpt(log: ByteReader, finished: boolean) {
  const { bytes, start } = log.info();
  if (finished && !start && bytes <= inlineBytes) {
    try {
      return { output: new TextDecoder("utf-8", { fatal: true }).decode(log.read(0, bytes)) };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  const offset = Math.max(start, bytes - 4096);
  return {
    preview: new TextDecoder().decode(log.read(offset, bytes - offset)),
    omittedBytes: offset,
  };
}

export const processTools = Effect.fn("processTools")(function* (session: Session) {
  const fs = yield* FileSystem.FileSystem;
  const output = Effect.fnUntraced(function* (ref: Output) {
    const execution = yield* session.execution(ref.id);
    if (execution.kind !== "process") return yield* invalid("Unknown process output");
    const log = execution[ref.stream];
    const { bytes, start } = log.info();
    const until = ref.until ?? bytes;
    if (!Number.isSafeInteger(until) || until < 0 || until > bytes)
      return yield* invalid("Invalid snapshot");
    return { log, until, start };
  });

  const snapshot = Effect.fnUntraced(function* (ref: Output) {
    const { until } = yield* output(ref);
    return { ...ref, until };
  });

  const read = Effect.fnUntraced(function* (
    ref: Output,
    offset: number = 0,
    limit: number = 65536,
  ) {
    const { log, until } = yield* output(ref);
    if (limit < 1 || limit > inlineBytes || offset > until)
      return yield* invalid("Invalid byte range");
    const data = yield* Effect.try({
      try: () => log.read(offset, Math.min(limit, until - offset)),
      catch: asInputError,
    });
    const next = offset + data.length;
    return { data, next, eof: next === until && (ref.until !== undefined || log.info().eof) };
  });

  const source = Effect.fnUntraced(function* (ref: Source) {
    if (ref.type === "file") return fs.stream(ref.path);
    const { log, start, until } = yield* output(ref);
    if (start > 0 && until > 0)
      return yield* invalid("Output expired. Cannot replay from byte zero");
    return log.stream(ref.until);
  });

  const start = Effect.fnUntraced(function* (command: string, options: BashOptions = {}) {
    const { stdin, cwd } = options;
    let feed;
    if (typeof stdin === "string") {
      const encoded = encoder.encode(stdin);
      if (encoded.length > inlineBytes) return yield* invalid("Inline stdin exceeds 1 MiB");
      feed = Stream.make(encoded);
    } else if (stdin?.type === "interactive") feed = "interactive" as const;
    else if (stdin) feed = yield* source(stdin);
    return yield* session.spawn(
      { executable: "bash", args: ["-c", command], cwd, stdin: feed },
      command,
    );
  });

  const startImage = Effect.fnUntraced(function* (ref: Source) {
    const label = ref.type === "file" ? ref.path : `${ref.id}.${ref.stream}`;
    return yield* session.readImage(yield* source(ref), `readImage ${label}`);
  });

  const input = Effect.fnUntraced(function* (id: number) {
    const execution = yield* session.execution(id);
    if (execution.kind !== "process" || !execution.stdin) return yield* invalid("stdin is closed");
    return execution.stdin;
  });

  const wait = Effect.fnUntraced(function* (id: number, waitMs: number = 0) {
    const { status } = yield* session.observe(id, { waitMs, maxBytes: 0 });
    const execution = yield* session.execution(id);
    const common =
      execution.kind === "process"
        ? {
            id,
            status,
            stdout: describe(id, "stdout", execution.stdout),
            stderr: describe(id, "stderr", execution.stderr),
            ...excerpt(execution.output, status === "succeeded"),
          }
        : { id, status };
    if (status === "running") return common;
    const result = yield* session.result(id);
    if (result.status === "failed") {
      const error = result.error.value;
      return {
        ...common,
        error: error && typeof error === "object" && "message" in error ? error.message : error,
      };
    }
    if (result.status === "cancelled") return common;
    const value = result.value;
    if (execution.kind === "image" && value.type === "bytes") {
      return {
        ...common,
        type: "image",
        mimeType: imageMimeType(value.value),
        data: Base64.encode(value.value),
      };
    }
    const exit = value.value;
    if (execution.kind === "process" && exit && typeof exit === "object") {
      if ("exitCode" in exit) return { ...common, exitCode: exit.exitCode };
      if ("signal" in exit) return { ...common, signal: exit.signal };
    }
    return yield* invalid("Unexpected execution result");
  });

  return {
    start,
    startImage,
    wait,
    cancel: session.cancel,
    list: session.list,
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
});
