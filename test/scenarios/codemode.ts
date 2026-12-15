import assert from "node:assert/strict";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { Effect, Option, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const child = yield* ChildProcess.make(process.execPath, [
    "-e",
    'process.stdin.resume(); console.log("ready")',
  ]);

  const firstLine = child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
  const sandbox = new CodemodeSandbox({
    timeoutMs: 5_000,
    tools: [
      {
        name: "readLine",
        execute: (_, { signal }) => Effect.runPromise(firstLine, { signal }),
      },
    ],
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => sandbox.close()));

  const result = yield* Effect.promise(() => sandbox.execute("return await tools.readLine()"));
  if (!result.ok) throw new Error(result.error.message);
  assert.equal(result.value, "ready");
  assert.equal(yield* child.isRunning, true);
  return child.pid;
});

const pid = await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(platform)));
assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
console.log(process.versions.bun ? "bun" : "node");
