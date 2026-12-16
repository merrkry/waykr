import { CodemodeSandbox, type CodemodeTool } from "@earendil-works/pi-codemode";
import { Effect, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { processTools } from "./process.js";
import type { Session } from "../session.js";
import { render } from "./output.js";
import { roundWait } from "./wait.js";

const Output = Schema.Struct({
  type: Schema.Literal("output"),
  id: Schema.Natural,
  stream: Schema.Literals(["stdout", "stderr"]),
  until: Schema.optionalKey(Schema.Natural),
});
const File = Schema.Struct({ type: Schema.Literal("file"), path: Schema.String });
const Wait = Schema.Struct({ yieldMs: Schema.optionalKey(Schema.Natural) });
const Bash = Schema.Struct({
  ...Wait.fields,
  cwd: Schema.optionalKey(Schema.String),
  stdin: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      Output,
      File,
      Schema.Struct({ type: Schema.Literal("interactive") }),
    ]),
  ),
});
const Read = Schema.Struct({
  offset: Schema.optionalKey(Schema.Natural),
  limit: Schema.optionalKey(Schema.Natural),
  encoding: Schema.optionalKey(Schema.Literals(["utf8", "base64"])),
});

function global<A, E>(
  name: string,
  args: Schema.Decoder<A>,
  call: (args: A) => Effect.Effect<unknown, E>,
): CodemodeTool {
  const decode = Schema.decodeUnknownSync(args);
  return {
    name,
    spread: true,
    execute: (args, { signal }) => Effect.runPromise(call(decode(args)), { signal }),
  };
}

type Processes = Effect.Success<ReturnType<typeof processTools>>;

interface Round {
  waitMs?: number;
  timeoutMs?: number;
  steer?: AbortSignal;
}

function globals(sh: Processes, round: Round): CodemodeTool[] {
  const wait = roundWait(sh.wait, round.waitMs ?? 1000, round.steer);
  const id = Schema.Tuple([Schema.Natural]);
  return [
    global("bash", Schema.Tuple([Schema.String, Schema.optionalKey(Bash)]), ([command, options]) =>
      Effect.flatMap(sh.start(command, options), (id) => wait(id, options?.yieldMs)),
    ),
    global(
      "readImage",
      Schema.Tuple([Schema.Union([Schema.String, File, Output]), Schema.optionalKey(Wait)]),
      ([ref, options]) =>
        Effect.flatMap(
          sh.startImage(typeof ref === "string" ? { type: "file", path: ref } : ref),
          (id) => wait(id, options?.yieldMs),
        ),
    ),
    global("poll", id, ([id]) => sh.wait(id)),
    global("wait", Schema.Tuple([Schema.Natural, Schema.optionalKey(Wait)]), ([id, options]) =>
      wait(id, options?.yieldMs),
    ),
    global("list", Schema.Tuple([]), () => sh.list()),
    global("cancel", id, ([id]) => sh.cancel(id)),
    global("write", Schema.Tuple([Schema.Natural, Schema.String]), ([id, text]) =>
      sh.write(id, text),
    ),
    global("close", id, ([id]) => sh.close(id)),
    global("snapshot", Schema.Tuple([Output]), ([ref]) => sh.snapshot(ref)),
    global("read", Schema.Tuple([Output, Schema.optionalKey(Read)]), ([ref, options]) =>
      Effect.gen(function* () {
        const offset = options?.offset ?? 0;
        const { data, next, eof } = yield* sh.read(ref, offset, options?.limit);
        if (options?.encoding === "base64") return { data: Base64.encode(data), next, eof };
        // Leave incomplete UTF-8 bytes for the next page, including a split
        // character at the end of a still-growing output.
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, {
          stream: !eof,
        });
        const consumed = new TextEncoder().encode(text).length;
        if (data.length && !consumed && data.length === options?.limit) {
          throw new RangeError("Increase limit to fit a UTF-8 character");
        }
        return { text, next: offset + consumed, eof };
      }),
    ),
  ];
}

export const makeCodemode = Effect.fn("makeCodemode")(function* (supervisor: Session) {
  const sh = yield* processTools(supervisor);
  const session = new AbortController();
  const workers = new Set<Promise<void>>();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      session.abort(new Error("Session closed"));
      return Promise.all(workers);
    }).pipe(
      Effect.asVoid,
      Effect.timeoutOrElse({
        duration: "3 seconds",
        orElse: () => Effect.die(new Error("QuickJS workers did not exit")),
      }),
    ),
  );
  const execute = (code: string, options: Round = {}) =>
    Effect.acquireUseRelease(
      Effect.sync(
        () =>
          new CodemodeSandbox({
            globals: globals(sh, options),
            // Loading WASM can finish after the script or session has ended.
            acquireWorker() {
              session.signal.throwIfAborted();
              const { promise, resolve } = Promise.withResolvers<void>();
              workers.add(promise);
              return () => {
                workers.delete(promise);
                resolve();
              };
            },
            memoryLimitBytes: 256 * 1024 * 1024,
            timeoutMs: options.timeoutMs ?? 5000,
          }),
      ),
      (sandbox) =>
        Effect.promise((signal) =>
          sandbox.execute(code, { signal: AbortSignal.any([signal, session.signal]) }),
        ).pipe(Effect.map((result) => render(result))),
      (sandbox) => Effect.promise(() => sandbox.close()),
    );

  return { execute };
});
