import { defaultProcessEnv } from "@waykr/client/contract";
import { Effect, FileSystem, Path, Option } from "effect";
import { makeProcessBackend } from "./process/backend.js";
import type { Command } from "./process/backend.js";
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

export type Environment = Effect.Success<ReturnType<typeof makeLocalEnvironment>>;
