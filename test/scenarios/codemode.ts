import assert from "node:assert/strict";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { Deferred, Effect, Option, Stream, type PlatformError } from "effect";
import { ChildProcess } from "effect/process";
import { makeOperations } from "../../src/operation/runtime.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const operations = yield* makeOperations<
    { pid: number; line: string },
    PlatformError.PlatformError
  >();
  const resume = yield* Deferred.make<void>();
  const readLine = Effect.gen(function* () {
    const child = yield* ChildProcess.make(process.execPath, [
      "-e",
      'process.stdin.resume(); console.log("ready")',
    ]);
    yield* Deferred.await(resume);
    const line = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    assert.equal(yield* child.isRunning, true);
    return { pid: child.pid, line };
  }).pipe(Effect.provide(platform));

  const collect = Effect.gen(function* () {
    const [entry] = yield* operations.list();
    assert.equal(entry?.label, "read");
    assert.equal(entry.status, "running");
    yield* Deferred.succeed(resume, undefined);
    return yield* operations.wait(entry.id, 3000);
  });

  const sandbox = new CodemodeSandbox({
    timeoutMs: 5_000,
    tools: [
      {
        name: "start",
        execute: (_, { signal }) =>
          Effect.runPromise(operations.start("read", readLine), { signal }),
      },
      {
        name: "collect",
        execute: (_, { signal }) => Effect.runPromise(collect, { signal }),
      },
    ],
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => sandbox.close()));

  const first = yield* Effect.promise(() =>
    sandbox.execute('await tools.start(); throw Error("lost ID")'),
  );
  assert.equal(first.ok, false);
  assert.match(first.error.message, /lost ID/);

  const next = yield* Effect.promise(() => sandbox.execute("return await tools.collect()"));
  if (!next.ok) throw new Error(next.error.message);
  const [entry] = yield* operations.list();
  assert.ok(entry);
  const result = yield* operations.poll(entry.id);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(next.value, result);
  assert.equal(result.value.line, "ready");
  assert.throws(() => process.kill(result.value.pid, 0), { code: "ESRCH" });
});

await Effect.runPromise(Effect.scoped(scenario));
console.log(process.versions.bun ? "bun" : "node");
