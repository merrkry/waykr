import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { platform } from "../../src/platform.js";

it.live.each(["node", "bun"])(
  "%s recovers a child process result after a Codemode script throws",
  (runtime) =>
    Effect.gen(function* () {
      const host = yield* ChildProcess.make(runtime, ["dist/test/scenarios/codemode.js"], {
        stderr: "inherit",
        forceKillAfter: "1 second",
      });
      const output = yield* host.stdout.pipe(Stream.decodeText(), Stream.mkString);
      expect(yield* host.exitCode).toBe(0);
      expect(output.trim()).toBe(runtime);
    }).pipe(Effect.provide(platform)),
  10_000,
);
