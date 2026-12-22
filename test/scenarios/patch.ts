import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const runtime = yield* testRuntime();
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

  // Same-path Delete + Add atomically replaces an existing regular file while
  // preserving permissions, and a failing later hunk leaves no stray directories.
  const replaced = dir + "/replace-me.ts";
  const neverCreatedDir = dir + "/never-created";
  const templateText = "const s = `hello ${name}\\n\\\\path`;\n";
  yield* fs.writeFileString(replaced, "original content\n");
  yield* fs.chmod(replaced, 0o750);
  yield* reject(
    `*** Add File: ${neverCreatedDir}/nested/file.txt
+hello
*** Delete File: ${replaced}
*** Add File: ${replaced}
+should not commit
*** Update File: ${dest}
@@
-missing context
+nope`,
    /missing context/,
  );
  assert.equal(yield* fs.exists(neverCreatedDir), false);
  assert.equal(yield* fs.readFileString(replaced), "original content\n");

  const replacedResult = yield* run(
    `*** Delete File: ${replaced}\n*** Add File: ${replaced}\n+${templateText.trimEnd()}`,
  );
  assert.equal(replacedResult.status, "succeeded", JSON.stringify(replacedResult));
  assert.deepEqual(replacedResult.value, { type: "json", value: [`M ${replaced}`] });
  assert.equal(yield* fs.readFileString(replaced), templateText);
  assert.equal((yield* fs.stat(replaced)).mode & 0o777, 0o750);

  // Reject missing targets, symlinks, reversed Add+Delete, and triple repeats.
  yield* reject(
    `*** Delete File: ${dir}/missing\n*** Add File: ${dir}/missing\n+x`,
    /NotFound|ENOENT|No such file/i,
  );
  const link = dir + "/link";
  yield* fs.symlink(replaced, link);
  yield* reject(`*** Delete File: ${link}\n*** Add File: ${link}\n+x`, /not a regular file/);
  yield* reject(
    `*** Add File: ${dir}/fresh\n+a\n*** Delete File: ${dir}/fresh`,
    /Repeated patch path/,
  );
  yield* reject(
    `*** Delete File: ${replaced}\n*** Add File: ${replaced}\n+a\n*** Add File: ${replaced}\n+b`,
    /Repeated patch path/,
  );
});
await runScenario(scenario);
