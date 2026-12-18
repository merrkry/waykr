import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import { makeRuntime } from "../../src/runtime.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const runtime = yield* makeRuntime();
  const run = Effect.fnUntraced(function* (body: string) {
    const id = yield* runtime.evaluate({
      code: "return apply_patch(input)",
      input: `*** Begin Patch\n${body}\n*** End Patch`,
    });
    return yield* runtime.result(id);
  });
  const reject = Effect.fnUntraced(function* (body: string, reason: RegExp) {
    const result = yield* run(body);
    assert.equal(result.status, "failed");
    assert.match(JSON.stringify(result.error), reason);
  });

  const script = dir + "/script";
  const dest = dir + "/new/script";
  const old = dir + "/obsolete";
  yield* fs.writeFileString(script, "first\r\nold\r\nsecond\r\nold\r\nend\r\n");
  yield* fs.chmod(script, 0o755);
  yield* fs.writeFileString(old, "keep me");
  yield* reject(
    `*** Delete File: ${old}
*** Update File: ${script}
@@
-absent
+new`,
    /script.*line 4.*absent/,
  );
  assert.equal(yield* fs.readFileString(old), "keep me");
  yield* reject(`*** Add File: ${old}\n+overwrite`, /already exists/);
  yield* reject(
    `*** Update File: ${script}\n*** Move to: ${old}\n@@\n-old\n+new`,
    /already exists/,
  );
  yield* reject(`*** Add File: ${dest}\nmissing prefix`, /line 3/);
  assert.equal(yield* fs.exists(dest), false);
  assert.equal(yield* fs.readFileString(old), "keep me");

  const result = yield* run(`*** Update File: ${script}
*** Move to: ${dest}
@@ second
-old
+updated
@@
-end
+done
*** End of File
*** Delete File: ${old}
*** Add File: ${dir}/empty`);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(yield* fs.readFileString(dest), "first\r\nold\r\nsecond\r\nupdated\r\ndone\r\n");
  assert.equal((yield* fs.stat(dest)).mode & 0o777, 0o755);
  assert.equal(yield* fs.exists(script), false);
  assert.equal(yield* fs.exists(old), false);
  assert.equal(yield* fs.readFileString(dir + "/empty"), "");

  // Two callers that read the same version cannot both replace it.
  const competing = yield* Effect.all(
    ["left", "right"].map((word) => run(`*** Update File: ${dest}\n@@\n-updated\n+${word}`)),
    { concurrency: "unbounded" },
  );
  assert.deepEqual(competing.map((r) => r.status).sort(), ["failed", "succeeded"]);
  const winner = competing[0]?.status === "succeeded" ? "left" : "right";
  assert.equal(yield* fs.readFileString(dest), `first\r\nold\r\nsecond\r\n${winner}\r\ndone\r\n`);
  assert.deepEqual(yield* fs.readDirectory(dir + "/new"), ["script"]);

  const large = "x".repeat(1024 * 1024);
  yield* fs.writeFileString(script, large + "\nold\n");
  assert.equal((yield* run(`*** Update File: ${script}\n@@\n-old\n+new`)).status, "succeeded");
  assert.equal(yield* fs.readFileString(script), large + "\nnew\n");
  yield* fs.truncate(script, 16 * 1024 * 1024 + 1);
  yield* reject(`*** Update File: ${script}\n@@\n+more`, /exceeds .*MiB/);
  yield* fs.writeFile(script, new Uint8Array([0xff, 0x0a]));
  yield* reject(`*** Update File: ${script}\n@@\n+more`, /UTF-8/);
  assert.deepEqual(Array.from(yield* fs.readFile(script)), [0xff, 0x0a]);
});
await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
