import { defaultProcessEnv } from "@waykr/client/contract";
import { Effect, FileSystem, Path, Option, Predicate, Stream } from "effect";
import { makeProcessBackend } from "./process/backend.js";
import { asInputError, invalid } from "./input.js";
import type { Prepare } from "./execution/supervisor.js";
import type { Command, ProcessExecution } from "./process/backend.js";
import { childEnv } from "./process/env.js";
import { makePatch } from "./patch.js";

// Opening a regular file per page keeps descriptors local to the read. The
// identity check detects replacements and common edits, without locking the file.
const fileVersion = (info: FileSystem.File.Info) =>
  [
    info.dev,
    Option.getOrUndefined(info.ino),
    info.size,
    Option.getOrUndefined(info.mtime)?.getTime(),
  ].join("/");

// A local working directory resolves relative paths. It is not a sandbox.
export const makeLocalEnvironment = Effect.fn("makeLocalEnvironment")(function* (
  cwd: string = process.cwd(),
  env: Readonly<Record<string, string>> = defaultProcessEnv(),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = path.resolve(cwd);
  const resolve = (name: string) => path.resolve(base, name);
  const processEnv = childEnv(env);
  const prepare = yield* makeProcessBackend(processEnv);
  const patch = yield* makePatch(resolve);
  const pageFile = (name: string, offset: number, maxBytes: number, expected?: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const filename = resolve(name);
        if ((yield* fs.stat(filename)).type !== "File") {
          return yield* Effect.fail(new Error("Only regular files are supported"));
        }
        const file = yield* fs.open(filename);
        const info = yield* file.stat;
        const stamp = fileVersion(info);
        if (expected !== undefined && expected !== stamp) {
          return yield* Effect.fail(new Error("FileChanged"));
        }
        if (
          info.type !== "File" ||
          BigInt(offset) > info.size ||
          info.size > BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          return yield* Effect.fail(new Error("Bad file or offset"));
        }
        const length = Number(info.size) - offset;
        const data = new Uint8Array(Math.min(length, maxBytes));
        let n = 0;
        while (n < data.length) {
          const read = yield* file.read(data.subarray(n), { position: BigInt(offset + n) });
          if (!read) {
            return yield* Effect.fail(new Error("FileChanged"));
          }
          n += read;
        }
        if (fileVersion(yield* file.stat) !== stamp) {
          return yield* Effect.fail(new Error("FileChanged"));
        }
        return { data, eof: n === length, stamp };
      }),
    );
  return {
    processEnv,
    pageFile,
    patch,
    resolve,
    readFile: (name: string) => fs.stream(resolve(name)),
    prepareProcess: (command: Command) => prepare({ ...command, cwd: resolve(command.cwd ?? ".") }),
  };
});

type Local = Effect.Success<ReturnType<typeof makeLocalEnvironment>>;

export interface FilePage {
  data: Uint8Array;
  eof: boolean;
  stamp: string;
}

export interface Environment extends Omit<Local, "pageFile" | "prepareProcess"> {
  pageFile(
    this: void,
    name: string,
    offset: number,
    maxBytes: number,
    expected?: string,
  ): Effect.Effect<FilePage, Error>;
  prepareProcess(command: Command): Effect.Effect<Prepare<ProcessExecution>, Error>;
}

/** A trusted adapter owns the sandbox and tears it down after host.close().
 * Treat every command, path and patch as untrusted. Resolve them inside the
 * same workspace, including absolute paths, symlinks and patch destinations.
 * Errors from these operations can be shown to the model. */
export interface ToolEnvironment {
  /** Absolute working directory inside the environment. */
  readonly cwd: string;
  /** Fixed host executable and complete launcher environment. Supply a trusted
   * PATH for the host Bash output relay. Never interpolate commands into shell code.
   * Waykr manages the launcher process, stdin, output and cancellation. */
  readonly launcher: {
    readonly executable: string;
    readonly env: Readonly<Record<string, string>>;
    /** Return launcher arguments or throw to deny. An explicit command cwd
     * is passed verbatim. Resolve relative paths from the environment cwd. */
    args(command: {
      executable: string;
      args: ReadonlyArray<string>;
      cwd: string;
    }): ReadonlyArray<string>;
  };
  /** Read up to maxBytes at a byte offset. Return a stable version stamp
   * that changes on edits. Used for readers, images and process stdin. */
  readFile(
    path: string,
    options: { offset: number; maxBytes: number; signal: AbortSignal },
  ): Promise<FilePage>;
  /** Apply the apply_patch text and return one change summary per path. */
  patch(text: string, signal: AbortSignal): Promise<Array<string>>;
}

export const makeToolEnvironment = Effect.fn("makeToolEnvironment")(function* (
  adapter: ToolEnvironment,
) {
  const path = yield* Path.Path;
  const { cwd, launcher } = adapter;
  if (
    !cwd ||
    !path.isAbsolute(cwd) ||
    !launcher?.executable ||
    !path.isAbsolute(launcher.executable) ||
    !launcher.env ||
    typeof launcher.args !== "function" ||
    typeof adapter.readFile !== "function" ||
    typeof adapter.patch !== "function"
  ) {
    return yield* invalid("Invalid tool environment");
  }
  const { executable } = launcher;
  const processEnv = childEnv(launcher.env);
  const prepare = yield* makeProcessBackend(processEnv);
  const prepareProcess = Effect.fnUntraced(function* (command: Command) {
    const args = yield* Effect.try({
      try: () =>
        launcher.args({
          executable: command.executable,
          args: command.args ?? [],
          cwd: command.cwd ?? cwd,
        }),
      catch: asInputError,
    });
    if (!Array.isArray(args) || !args.every(Predicate.isString)) {
      return yield* invalid("Invalid launcher arguments");
    }
    return yield* prepare({ executable, args, stdin: command.stdin, merged: !!command.merged });
  });
  const readChunk = Effect.fnUntraced(function* (
    name: string,
    offset: number,
    maxBytes: number,
    expected?: string,
  ) {
    const page = yield* Effect.tryPromise({
      try: (signal) => adapter.readFile(name, { offset, maxBytes, signal }),
      catch: asInputError,
    });
    if (expected !== undefined && expected !== page.stamp) {
      return yield* invalid("FileChanged");
    }
    if (
      !Predicate.isUint8Array(page.data) ||
      typeof page.stamp !== "string" ||
      typeof page.eof !== "boolean" ||
      page.data.length > maxBytes ||
      (!page.eof && !page.data.length)
    ) {
      return yield* invalid("Invalid file page");
    }
    return page;
  });
  // A text reader needs a full range or EOF to distinguish a split UTF-8
  // character from a byte budget too small to hold the next character.
  const pageFile = Effect.fnUntraced(function* (
    name: string,
    offset: number,
    maxBytes: number,
    expected?: string,
  ) {
    const first = yield* readChunk(name, offset, maxBytes, expected);
    if (first.eof || first.data.length === maxBytes) {
      return first;
    }
    const data = new Uint8Array(maxBytes);
    data.set(first.data);
    let used = first.data.length;
    for (;;) {
      const chunk = yield* readChunk(name, offset + used, maxBytes - used, first.stamp);
      data.set(chunk.data, used);
      used += chunk.data.length;
      if (chunk.eof || used === maxBytes) {
        return { data: data.subarray(0, used), eof: chunk.eof, stamp: first.stamp };
      }
    }
  });
  return {
    cwd,
    processEnv,
    resolve: (name: string) => path.resolve(cwd, name),
    prepareProcess,
    pageFile,
    readFile: (name: string) => {
      type Cursor = { offset: number; stamp?: string };
      return Stream.unfold({ offset: 0 }, ({ offset, stamp }: Cursor) =>
        Effect.gen(function* () {
          if (offset < 0) {
            return undefined;
          }
          const page = yield* readChunk(name, offset, 65_536, stamp);
          return [
            page.data,
            { offset: page.eof ? -1 : offset + page.data.length, stamp: page.stamp },
          ] as const;
        }),
      );
    },
    patch: (text: string) =>
      Effect.tryPromise({
        try: (signal) => adapter.patch(text, signal),
        catch: asInputError,
      }),
  };
});
