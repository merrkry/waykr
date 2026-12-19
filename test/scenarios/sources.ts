import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { platform } from "../../src/platform.js";
import { makeRuntime } from "../../src/runtime.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* makeRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* runtime.result(yield* runtime.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });

  const script = yield* runtime.evaluate({ code: "return 42" });
  const message = yield* run("return execution(input).stdout.text().catch(e => e.message)", script);
  assert.match(String(message), new RegExp(`QuickJS.*${script}.*stdout.*result\\(\\)`));

  // A complete read started on a live pipe must include the bytes written later.
  assert.deepEqual(
    yield* run(`
    const p = await spawn({runtime:"process", executable:"cat", stdin:{type:"interactive"}})
    await write(p.id, "[1")
    const reader = p.content.reader()
    const first = await reader.read()
    const prefix = await snapshot(p.stdout)
    const pending = p.stdout.json()
    const partial = await prefix.json().catch(e => e.name)
    await write(p.id, ",2]")
    await close(p.id)
    const parsed = await pending
    await p.result()
    return [first.parts[0].text, await prefix.text(), partial, parsed, await p.combined.text(),
      await p.stderr.text(), (await reader.read()).parts[0].text, await p.stdout.json()]
  `),
    ["[1", "[1", "SyntaxError", [1, 2], "[1,2]", "", ",2]", [1, 2]],
  );

  assert.deepEqual(
    yield* run(`
    const p = await bash("printf 中")
    const bytes = await p.stdout.bytes()
    return [bytes.length, [...bytes], await p.combined.text()]
  `),
    [3, [228, 184, 173], "中"],
  );

  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const path = dir + "/data.json";
  const json = JSON.stringify({ message: "文".repeat(22_000) });
  yield* fs.writeFileString(path, json);
  assert.deepEqual(
    yield* run(
      `
    const f = file(input)
    const link = await spawn({runtime:"quickjs",input,code:"return file(input)"})
    const saved = byteSource(await link.result())
    return [(await f.json()).message.length, await saved.text() === await f.text(),
      (await saved.bytes()).length]
  `,
      path,
    ),
    [22_000, true, Buffer.byteLength(json)],
  );

  assert.deepEqual(
    yield* run(`
    const job = await spawn({runtime:"quickjs", code:"return new Uint8Array([0,255,42])"})
    const ref = byteSource({type:"result", id:job.id})
    const data = await ref.bytes()
    data[0] = 5
    return [[...await ref.bytes()], await ref.text().catch(e => e.name)]
  `),
    [[0, 255, 42], "TypeError"],
  );

  const cap = 1024 * 1024;
  yield* fs.writeFile(path, new Uint8Array(cap));
  assert.equal(yield* run("return (await file(input).bytes()).length", path), cap);
  yield* fs.writeFile(path, new Uint8Array(cap + 1));
  assert.match(
    String(yield* run("return file(input).text().catch(e => e.message)", path)),
    /exceeds 1 MiB/,
  );
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
