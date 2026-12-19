import { Effect, Stream } from "effect";
import { asInputError, invalid } from "../execution/history.js";
import { OutputExpired } from "../execution/supervisor.js";
import type { ReadOptions } from "../execution/consumer.js";
import type { OutputSource as Output, RetainedSource } from "../execution/source.js";
import { inlineBytes } from "./backend.js";
import type { ProcessSpec, ProcessOptions } from "./executions.js";
import type { Host } from "../runtime.js";

const encoder = new TextEncoder();

export function processTools(runtime: Host, parent?: number) {
  const snapshot = Effect.fnUntraced(function* (ref: Output) {
    const { until } = yield* runtime.output(ref);
    return { type: ref.type, id: ref.id, stream: ref.stream, until };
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
    return { data, next, eof: next === until && (ref.until !== undefined || log.info().eof) };
  });

  const readNext = Effect.fnUntraced(function* (
    ref: Output | RetainedSource,
    offset: number,
    { waitMs, maxBytes = 65_536 }: ReadOptions,
  ) {
    if (maxBytes < 1 || maxBytes > inlineBytes) {
      return yield* invalid("Invalid byte range");
    }
    if (ref.type !== "output") {
      return yield* runtime.readAttachment(ref, offset, maxBytes);
    }
    const { log, until } = yield* runtime.output(ref);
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
      feed = Stream.unwrap(Effect.mapError(runtime.source(stdin), asInputError));
    } else if (stdin) {
      feed = yield* runtime.source(stdin);
    }
    return yield* runtime.spawn({ executable, args, cwd, stdin: feed }, label, parent);
  });

  const start = (command: string, options: typeof ProcessOptions.Type = {}) =>
    spawn({ ...options, runtime: "process", executable: "bash", args: ["-c", command] }, command);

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
