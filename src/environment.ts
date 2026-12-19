import { Effect, FileSystem, Path } from "effect";
import { makeProcessBackend } from "./process/backend.js";
import type { Command } from "./process/backend.js";
import { makePatch } from "./patch.js";

// A local working directory resolves relative paths. It is not a sandbox.
export const makeLocalEnvironment = Effect.fn("makeLocalEnvironment")(function* (
  cwd: string = process.cwd(),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = path.resolve(cwd);
  const resolve = (name: string) => path.resolve(base, name);
  const prepare = yield* makeProcessBackend();
  const patch = yield* makePatch(resolve);
  return {
    patch,
    resolve,
    readFile: (name: string) => fs.stream(resolve(name)),
    prepareProcess: (command: Command) => prepare({ ...command, cwd: resolve(command.cwd ?? ".") }),
  };
});

export type Environment = Effect.Success<ReturnType<typeof makeLocalEnvironment>>;
