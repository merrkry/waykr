import type { Cause, Redacted } from "effect";
import { Effect, Queue, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { invalid } from "../input.js";
import type { ByteReader, ByteStream, ByteWriter } from "../execution/io.js";
import { json } from "../execution/result.js";
import type { Prepare } from "../execution/supervisor.js";

// The platform spawner supplies sockets. Bash process substitution creates
// a real pipe before the user shell starts. A separate exec keeps the relay
// out of its job table ($! and wait) and closes the temporary pipe descriptor.
// The launcher runs with -p to skip BASH_ENV. Only the user shell loads it.
// The spawner sends SIGTERM to the group on nonzero exit. The relay must
// finish draining the pipe in that case. Set the disposition before fork to
// avoid a race, and restore it before running the user's command.
const sharedPipe = `relay=$(command -p -v cat) || exit 127
trap '' TERM
exec > >(exec "$relay") 2>&1 || exit 1
trap - TERM
exec "$@"`;

const historyBytesPerStream = 1024 * 1024;

export interface ProcessExecution {
  readonly kind: "process";
  readonly exit?: { exitCode: number } | { signal: string } | undefined;
  readonly stdin?: ByteWriter;
  readonly output: ByteReader & { readonly stderr?: ByteReader };
}

export interface Command {
  readonly executable: string;
  readonly merged?: boolean;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly stdin?: ByteStream | "interactive" | undefined;
}

function writer(input: Queue.Queue<Uint8Array, Cause.Done>): ByteWriter {
  // Different scripts can write the same pipe. Keep a final offer and EOF
  // together even when the offer has to wait for queue space.
  const serialize = Semaphore.makeUnsafe(1).withPermits(1);
  const close = Effect.asVoid(Queue.end(input));
  return {
    write: (data, last = false) => {
      if (data.length > 65_536) {
        return Effect.fail(invalid("stdin writes are limited to 65536 bytes"));
      }
      const offer = Queue.offer(input, new Uint8Array(data));
      return serialize(
        Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(restore(offer), (accepted) => {
            if (!accepted) {
              return Effect.fail(invalid("stdin is closed"));
            }
            // A fast peer may have consumed the final chunk and exited already.
            return last ? close : Effect.void;
          }),
        ),
      );
    },
    close: serialize(close),
  };
}

export const makeProcessBackend = Effect.fn("makeProcessBackend")(function* (
  env: Readonly<Record<string, Redacted.Redacted<string>>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return Effect.fnUntraced(function* ({ executable, args = [], cwd, stdin, merged }: Command) {
    let input: Queue.Queue<Uint8Array, Cause.Done> | undefined;
    let feed: ChildProcess.CommandInput;
    if (stdin === "interactive") {
      input = yield* Queue.bounded<Uint8Array, Cause.Done>(16);
      // The child can close stdin long before it exits. The settlement hook
      // also covers cancellation or a failed launch before the feeder starts.
      feed = Stream.ensuring(Stream.fromQueue(input), Queue.shutdown(input));
    } else {
      feed = stdin ?? "ignore";
    }
    const prepare: Prepare<ProcessExecution> = (open) => {
      let outcome: ProcessExecution["exit"];
      const stdout = open(historyBytesPerStream);
      const stderr = merged ? undefined : open(historyBytesPerStream);
      const run = Effect.gen(function* () {
        const launch = merged
          ? { program: "bash", args: ["-p", "-c", sharedPipe, "waykr", executable, ...args] }
          : { program: executable, args };
        const child = yield* spawner.spawn(
          ChildProcess.make(launch.program, launch.args, {
            cwd,
            env,
            stdin: feed,
            forceKillAfter: "1 second",
          }),
        );
        const drain = (stream: typeof child.stdout, log: typeof stdout) =>
          Stream.runForEach(stream, (chunk) => Effect.sync(() => log.append(chunk))).pipe(
            Effect.ensuring(Effect.sync(log.end)),
          );
        // In merged mode only launcher diagnostics can reach the original stderr.
        const drains = stderr
          ? [drain(child.stdout, stdout), drain(child.stderr, stderr)]
          : [drain(child.all, stdout)];
        const [exit] = yield* Effect.all([child.exitStatus, ...drains] as const, {
          concurrency: "unbounded",
        });
        outcome = exit._tag === "Exited" ? { exitCode: exit.code } : { signal: exit.signal };
        return json(outcome);
      });
      return {
        execution: {
          kind: "process",
          get exit() {
            return outcome;
          },
          output: stderr ? { ...stdout, stderr } : stdout,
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
