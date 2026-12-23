import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* testRuntime();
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
    await p.stdin.write("[1")
    const reader = p.content.reader()
    const first = await reader.read()
    const prefix = await p.stdout.bytesSnapshot()
    const pending = p.stdout.json()
    const partial = await prefix.json().catch(e => e.name)
    await p.stdin.write(",2]")
    await p.stdin.close()
    const parsed = await pending
    await p.result()
    return [first.parts[0].text, await prefix.text(), partial, parsed, await p.stdout.text(),
      await p.stderr.text(), (await reader.read()).parts[0].text, await p.stdout.json()]
  `),
    ["[1", "[1", "SyntaxError", [1, 2], "[1,2]", "", ",2]", [1, 2]],
  );

  assert.deepEqual(
    yield* run(`
    const p = await bash("printf 中")
    const bytes = await p.output.bytes()
    return [bytes.length, [...bytes], await p.output.text()]
  `),
    [3, [228, 184, 173], "中"],
  );

  // The snapshot contains one complete character (two bytes) and the first byte of 中.
  assert.deepEqual(
    yield* run(String.raw`
    const p = await bash("printf 'é\\344'; read -r line; printf '\\270\\255'; read -r line", {stdin:{type:"interactive"}})
    const raw = p.output.byteReader()
    while (raw.cursor < 3) await raw.read()
    const cut = await p.output.bytesSnapshot()
    const r = cut.textReader()
    const first = await r.read()
    const end = await r.read()
    const live = p.output.textReader({cursor:r.cursor})
    await p.stdin.write("go\n")
    const next = await live.read()
    await p.stdin.close()
    await p.result()
    const final = await p.output.bytesSnapshot()
    const saved = byteSource(JSON.parse(JSON.stringify(cut)))
    const copy = await bash("cat",{stdin:cut})
    return [cut.until,cut.eof,first.data,end.status,r.cursor,next.data,live.cursor,
      await saved.text(),[...await copy.output.bytes()],final.eof,await final.text()]
    `),
    [3, false, "é", "eof", 2, "中", 5, "é", [195, 169, 228], true, "é中"],
  );

  for (const byte of [228, 255]) {
    assert.deepEqual(
      yield* run(
        String.raw`
      const p=await bash("printf '\\"+input.toString(8)+"'; read -r line",{stdin:{type:"interactive"}})
      await p.output.byteReader().read()
      const cut=await p.output.bytesSnapshot()
      await p.stdin.close()
      await p.result()
      const final=await p.output.bytesSnapshot()
      const read=s=>Promise.all([s.text().catch(e=>e.name),s.textReader().read().then(v=>v.status,e=>e.name)])
      return [await read(cut),await read(final)]
    `,
        byte,
      ),
      [byte === 228 ? ["", "eof"] : ["TypeError", "TypeError"], ["TypeError", "TypeError"]],
    );
  }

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

await runScenario(scenario);
