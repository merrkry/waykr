import { Effect, Stream } from "effect";
import { asInputError, invalid } from "../execution/history.js";
import type { ByteReader } from "../execution/io.js";
import type { OutputSource as Output, ByteSource } from "../execution/source.js";
import type { Host } from "../session.js";

interface BashOptions {
  cwd?: string;
  stdin?: string | ByteSource | { type: "interactive" };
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

export function processTools(session: Host) {
  const snapshot = Effect.fnUntraced(function* (ref: Output) {
    const { until } = yield* session.output(ref);
    return { type: ref.type, id: ref.id, stream: ref.stream, until };
  });

  const read = Effect.fnUntraced(function* (
    ref: Output,
    offset: number = 0,
    limit: number = 65536,
  ) {
    const { log, until } = yield* session.output(ref);
    if (limit < 1 || limit > inlineBytes || offset > until)
      return yield* invalid("Invalid byte range");
    const data = yield* Effect.try({
      try: () => log.read(offset, Math.min(limit, until - offset)),
      catch: asInputError,
    });
    const next = offset + data.length;
    return { data, next, eof: next === until && (ref.until !== undefined || log.info().eof) };
  });

  const start = Effect.fnUntraced(function* (command: string, options: BashOptions = {}) {
    const { stdin, cwd } = options;
    let feed;
    if (typeof stdin === "string") {
      const encoded = encoder.encode(stdin);
      if (encoded.length > inlineBytes) return yield* invalid("Inline stdin exceeds 1 MiB");
      feed = Stream.make(encoded);
    } else if (stdin?.type === "interactive") feed = "interactive" as const;
    else if (stdin) feed = yield* session.source(stdin);
    return yield* session.spawn(
      { executable: "bash", args: ["-c", command], cwd, stdin: feed },
      command,
    );
  });

  const input = Effect.fnUntraced(function* (id: number) {
    const execution = yield* session.execution(id);
    if (execution.kind !== "process" || !execution.stdin) return yield* invalid("stdin is closed");
    return execution.stdin;
  });

  const wait = Effect.fnUntraced(function* (id: number, waitMs: number = 0) {
    const { status } = yield* session.observe(id, { waitMs, maxBytes: 0 });
    const execution = yield* session.execution(id);
    if (execution.kind !== "process") return yield* invalid("Expected a process execution");
    const common = {
      id,
      status,
      stdout: describe(id, "stdout", execution.stdout),
      stderr: describe(id, "stderr", execution.stderr),
      ...excerpt(execution.output, status === "succeeded"),
    };
    if (status === "running") return common;
    const result = yield* session.result(id);
    if (result.status === "failed") {
      if (result.error.type !== "json") return yield* invalid("Expected a process error");
      return { ...common, error: result.error.value };
    }
    if (result.status === "cancelled") return common;
    const exit = result.value.value;
    if (exit && typeof exit === "object") {
      if ("exitCode" in exit) return { ...common, exitCode: exit.exitCode };
      if ("signal" in exit) return { ...common, signal: exit.signal };
    }
    return yield* invalid("Unexpected execution result");
  });

  return {
    start,
    wait,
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
