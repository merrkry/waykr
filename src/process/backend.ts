import type { Cause, Redacted } from "effect";
import { Effect, Queue, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { invalid } from "../input.js";
import type { ByteReader, ByteStream, ByteWriter } from "../execution/io.js";
import { json } from "../execution/result.js";
import type { Prepare } from "../execution/supervisor.js";

const historyBytesPerStream = 1024 * 1024;

export interface ProcessExecution {
  readonly kind: "process";
  readonly stdin?: ByteWriter;
  readonly stdout: ByteReader;
  readonly stderr: ByteReader;
  readonly combined: ByteReader;
  readonly output: ByteReader;
}

export interface Command {
  readonly executable: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly stdin?: ByteStream | "interactive" | undefined;
}

function writer(input: Queue.Queue<Uint8Array, Cause.Done>): ByteWriter {
  return {
    write(data) {
      if (data.length > 65_536) {
        throw invalid("stdin writes are limited to 65536 bytes");
      }
      if (!Queue.offerUnsafe(input, new Uint8Array(data))) {
        throw invalid("stdin is closed or full");
      }
    },
    close() {
      if (!Queue.endUnsafe(input)) {
        throw invalid("stdin is closed");
      }
    },
  };
}

export const makeProcessBackend = Effect.fn("makeProcessBackend")(function* (
  env: Readonly<Record<string, Redacted.Redacted<string>>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return Effect.fnUntraced(function* ({ executable, args = [], cwd, stdin }: Command) {
    let input: Queue.Queue<Uint8Array, Cause.Done> | undefined;
    let feed: ChildProcess.CommandInput;
    if (stdin === "interactive") {
      input = yield* Queue.bounded<Uint8Array, Cause.Done>(16);
      feed = Stream.fromQueue(input);
    } else {
      feed = stdin ?? "ignore";
    }
    const prepare: Prepare<ProcessExecution> = (open) => {
      const stdout = open(historyBytesPerStream);
      const stderr = open(historyBytesPerStream);
      const combined = open(historyBytesPerStream);
      const run = Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(executable, args, {
            cwd,
            env,
            stdin: feed,
            forceKillAfter: "1 second",
          }),
        );
        const drain = (name: "stdout" | "stderr", log: typeof stdout) =>
          Stream.runForEach(child[name], (chunk) =>
            Effect.sync(() => {
              log.append(chunk);
              combined.append(chunk);
            }),
          ).pipe(Effect.ensuring(Effect.sync(log.end)));
        // Both pipes can reach EOF while the process is still waiting for input.
        const drainBoth = Effect.all([drain("stdout", stdout), drain("stderr", stderr)], {
          concurrency: "unbounded",
        }).pipe(Effect.ensuring(Effect.sync(combined.end)));
        const [exit] = yield* Effect.all([child.exitStatus, drainBoth], {
          concurrency: "unbounded",
        });
        return json(exit._tag === "Exited" ? { exitCode: exit.code } : { signal: exit.signal });
      });
      return {
        execution: {
          kind: "process",
          stdout,
          stderr,
          combined,
          output: combined,
          ...(input && { stdin: writer(input) }),
        },
        run,
        onSettled() {
          if (input) {
            Queue.shutdownUnsafe(input);
          }
        },
      };
    };
    return prepare;
  });
});
