import { Cause, Effect, FileSystem, Queue, Stream, type PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { asInputError, type History, invalid, makeHistory } from "./history.js";
import { makeOperations } from "../operation/runtime.js";

export interface Output {
  type: "output";
  id: number;
  stream: "stdout" | "stderr";
  until?: number;
}

export type Source = Output | { type: "file"; path: string };

export interface BashOptions {
  cwd?: string;
  stdin?: string | Source | { type: "interactive" };
}

type Input = Queue.Queue<Uint8Array, Cause.Done>;

interface Process {
  stdout: History;
  stderr: History;
  combined: History;
  input?: Input;
}

const encode = new TextEncoder();
const inlineBytes = 1024 * 1024;

function describe(id: number, stream: Output["stream"], history: History) {
  return { type: "output" as const, id, stream, ...history.info() };
}

function excerpt(log: History, finished: boolean) {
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

export const makeProcesses = Effect.fn("makeProcesses")(function* (sessionBytes?: number) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const open = makeHistory(sessionBytes);
  const processes = new Map<number, Process>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const process of processes.values()) {
        process.stdout.dispose();
        process.stderr.dispose();
        process.combined.dispose();
      }
      processes.clear();
    }),
  );
  const ops = yield* makeOperations<ChildProcessSpawner.ExitStatus, PlatformError.PlatformError>();

  function output(ref: Output) {
    const process = processes.get(ref.id);
    if (!process || (ref.stream !== "stdout" && ref.stream !== "stderr")) {
      throw invalid("Unknown process output");
    }
    const log = process[ref.stream];
    const { bytes, start } = log.info();
    const until = ref.until ?? bytes;
    if (!Number.isSafeInteger(until) || until < 0 || until > bytes)
      throw invalid("Invalid snapshot");
    return { log, until, start };
  }

  function snapshot(ref: Output): Output {
    const { until } = output(ref);
    return { type: "output", id: ref.id, stream: ref.stream, until };
  }

  function read(ref: Output, offset = 0, limit = 65536) {
    const { log, until } = output(ref);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > inlineBytes || offset > until) {
      throw invalid("Invalid byte range");
    }
    const data = log.read(offset, Math.min(limit, until - offset));
    const next = offset + data.length;
    return { data, next, eof: next === until && (ref.until !== undefined || log.info().eof) };
  }

  function source(ref: Source) {
    if (ref.type === "file") return fs.stream(ref.path);
    const { log, start, until } = output(ref);
    if (start > 0 && until > 0) throw invalid("Output expired. Cannot replay from byte zero");
    return log.stream(ref.until);
  }

  const start = Effect.fnUntraced(function* (command: string, options: BashOptions = {}) {
    const { stdin } = options;
    let input: Input | undefined;
    let feed: ChildProcess.CommandInput = "ignore";
    if (typeof stdin === "string") feed = Stream.make(encode.encode(stdin));
    else if (stdin?.type === "interactive") {
      input = yield* Queue.bounded<Uint8Array, Cause.Done>(16);
      feed = Stream.fromQueue(input);
    } else if (stdin) {
      feed = yield* Effect.try({ try: () => source(stdin), catch: asInputError });
    }
    const process: Process = {
      stdout: open(),
      stderr: open(),
      combined: open(inlineBytes),
      ...(input && { input }),
    };
    const run = Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("bash", ["-c", command], {
          cwd: options.cwd,
          stdin: feed,
          forceKillAfter: "1 second",
        }),
      );
      const drain = (name: Output["stream"]) =>
        Stream.runForEach(child[name], (chunk) =>
          Effect.sync(() => {
            process[name].append(chunk);
            process.combined.append(chunk);
          }),
        ).pipe(Effect.ensuring(Effect.sync(process[name].end)));
      const [status] = yield* Effect.all([child.exitStatus, drain("stdout"), drain("stderr")], {
        concurrency: "unbounded",
      });
      return status;
    });
    function settle() {
      process.stdout.end();
      process.stderr.end();
      process.combined.end();
      if (input) Queue.shutdownUnsafe(input);
    }
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const id = yield* ops.start(command, run, settle);
        processes.set(id, process);
        return id;
      }),
    );
  });

  function write(id: number, text: string) {
    const input = processes.get(id)?.input;
    const bytes = encode.encode(text);
    if (bytes.length > 65536) throw invalid("stdin writes are limited to 65536 bytes");
    if (!input || !Queue.offerUnsafe(input, bytes)) throw invalid("stdin is closed or full");
  }

  function close(id: number) {
    const input = processes.get(id)?.input;
    if (!input || !Queue.endUnsafe(input)) throw invalid("stdin is closed");
  }

  const wait = Effect.fnUntraced(function* (id: number, budgetMs: number = 0) {
    const state = yield* ops.wait(id, budgetMs);
    const process = processes.get(id)!;
    const common = {
      id,
      stdout: describe(id, "stdout", process.stdout),
      stderr: describe(id, "stderr", process.stderr),
      ...excerpt(process.combined, state.status === "succeeded"),
    };
    if (state.status === "failed")
      return { ...common, status: state.status, error: state.error.message };
    if (state.status === "succeeded") {
      const exit = state.value;
      return {
        ...common,
        status: state.status,
        ...(exit._tag === "Exited" ? { exitCode: exit.code } : { signal: exit.signal }),
      };
    }
    return { ...common, status: state.status };
  });

  return { start, wait, cancel: ops.cancel, list: ops.list, write, close, read, snapshot, source };
});
