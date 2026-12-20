import { defaultProcessEnv } from "@waykr/client/contract";
import { Effect, FileSystem, Path } from "effect";
import { makeProcessBackend } from "./process/backend.js";
import type { Command } from "./process/backend.js";
import { childEnv } from "./process/env.js";
import { makePatch } from "./patch.js";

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
  return {
    processEnv,
    patch,
    resolve,
    readFile: (name: string) => fs.stream(resolve(name)),
    prepareProcess: (command: Command) => prepare({ ...command, cwd: resolve(command.cwd ?? ".") }),
  };
});

export type Environment = Effect.Success<ReturnType<typeof makeLocalEnvironment>>;
