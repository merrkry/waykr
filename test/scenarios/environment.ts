import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import { makeLocalEnvironment } from "../../src/environment.js";
import { json } from "../../src/execution/result.js";
import { platform } from "../../src/platform.js";
import { makeRuntime } from "../../src/runtime.js";

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const environment = yield* makeLocalEnvironment(dir);
  const a = yield* makeRuntime({ environment, limits: { maxRunning: 1 } });
  const b = yield* makeRuntime({ environment });
  const patch = "*** Begin Patch\n*** Add File: sub/message\n+hello\n*** End Patch";
  const edit = yield* a.evaluate({ code: "return apply_patch(input)", input: patch });
  assert.deepEqual(yield* a.result(edit), { status: "succeeded", value: json(["A sub/message"]) });
  const running = yield* a.spawn({ executable: "cat", stdin: "interactive" });
  assert.deepEqual(yield* b.list(), []);
  const read = yield* b.evaluate({
    code: `
    const p = await bash("cat message", {cwd:"sub"})
    return [await file("sub/message").text(), await p.stdout.text()]
  `,
  });
  assert.deepEqual(yield* b.result(read), {
    status: "succeeded",
    value: json(["hello\n", "hello\n"]),
  });
  yield* b.shutdown;
  assert.equal((yield* a.observe(running)).status, "running");
  yield* a.cancel(running);
});
await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
