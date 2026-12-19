import assert from "node:assert/strict";
import { Deferred, Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { json } from "../../src/execution/result.js";
import { platform } from "../../src/platform.js";
import { makeRuntime } from "../../src/runtime.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* makeRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* runtime.result(yield* runtime.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });

  assert.deepEqual(
    yield* run(`
    const p = await bash("printf ok; exit 7")
    const exit = await p.result()
    return [Object.keys(p), JSON.stringify(p) === JSON.stringify({id:p.id}),
      (await p.status()).status, await p.stdout.text(), exit, await p.result()]
  `),
    [["id"], true, "succeeded", "ok", { exitCode: 7 }, { exitCode: 7 }],
  );
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  assert.equal(
    yield* run(
      `
    const build = await bash("printf ready > artifact", {cwd:input})
    if ((await build.result()).exitCode !== 0) throw Error("build failed")
    const test = await bash("cat artifact", {cwd:input})
    return test.stdout.text()
  `,
      cwd,
    ),
    "ready",
  );
  assert.deepEqual(
    yield* run(String.raw`
    const job = await bash("printf '\\377' >&2")
    const err = job.stderr.reader()
    const first = await err.read()
    return [(await job.content.reader().read()).parts, [...first.data], (await err.read()).status]
  `),
    [[{ type: "text", text: "�", lossy: true }], [255], "eof"],
  );

  // Wait for the first stream before allowing the second to write.
  assert.deepEqual(
    yield* run(`
    const p = await bash("printf out; exec 1>&-; read -r line; printf err >&2; exec 2>&-; read -r line", {
      stdin: { type: "interactive" }
    })
    const reader = p.combined.reader()
    const first = await reader.read()
    const prefix = await snapshot(p.combined)
    await write(p.id, "continue\\n")
    const second = await reader.read()
    const end = await reader.read({waitMs: 1000})
    const content = await p.content.reader().read()
    const state = await p.status()
    await write(p.id, "finish\\n")
    await p.result()
    const replay = await bash("cat", {stdin: prefix})
    const full = await bash("cat", {stdin: p.combined})
    return [String.fromCharCode(...first.data), String.fromCharCode(...second.data),
      end.status, content.eof, state.status, await replay.stdout.text(),
      content.parts[0].text, await full.stdout.text()]
  `),
    ["out", "err", "eof", true, "running", "out", "outerr", "outerr"],
  );

  const server = yield* run(`
    const p = await bash("printf ready; cat; exit 9", {stdin:{type:"interactive"}})
    const reader = p.content.reader()
    const startup = await reader.read()
    if (startup.parts[0].text !== "ready") throw Error("missing prompt")
    return {id:p.id,cursor:reader.cursor}
  `);
  assert.ok(server && typeof server === "object" && "cursor" in server);
  assert.ok(typeof server.cursor === "string");
  assert.deepEqual(
    yield* run(
      `
    const job=execution(input.id)
    const snapshotReader=(await snapshot(job.stdout)).reader()
    const liveReader=job.stdout.reader()
    const first = await snapshotReader.read()
    const copy = await liveReader.read()
    const pending = await liveReader.read({waitMs:5})
    const eof = await snapshotReader.read()
    const resumed=job.content.reader({cursor:input.cursor})
    return [String.fromCharCode(...first.data),String.fromCharCode(...copy.data),pending.status,eof.status,liveReader.cursor,
      await resumed.read({waitMs:0}), (await job.content.reader().read()).parts[0].text]
  `,
      server,
    ),
    ["ready", "ready", "pending", "eof", 5, { parts: [], eof: false, omittedBytes: 0 }, "ready"],
  );

  const reading = yield* Deferred.make<void>();
  const interrupted = yield* runtime.evaluate(
    {
      input: server,
      code: `
    const reader=execution(input.id).content.reader({cursor:input.cursor})
    const pending=reader.read()
    await Promise.resolve()
    await started()
    return pending
  `,
    },
    { started: () => Effect.as(Deferred.succeed(reading, undefined), null) },
  );
  yield* Deferred.await(reading);
  yield* runtime.cancel(interrupted);
  assert.deepEqual(yield* runtime.result(interrupted), { status: "cancelled" });

  const failed = yield* runtime.evaluate({
    input: server,
    code: `
    const job=execution(input.id)
    const waiting=job.content.reader({cursor:input.cursor}).read()
    const bytes=job.stdout.reader({cursor:5}).read()
    await write(input.id, "error")
    const chunk=(await waiting).parts[0].text
    if (chunk!=="error" || String.fromCharCode(...(await bytes).data)!==chunk)
      throw Error("wrong chunk: "+chunk)
    throw Error("after read")
  `,
  });
  assert.deepEqual(yield* runtime.result(failed), {
    status: "failed",
    error: json({ name: "Error", message: "after read" }),
  });

  assert.deepEqual(
    yield* run(
      `
    const p = execution(input.id)
    const reader = p.content.reader({cursor:input.cursor})
    const before = await reader.read({waitMs:0})
    await write(p.id,"abcdef")
    await close(p.id)
    await p.result()
    const [a,b] = await Promise.all([reader.read({maxBytes:3}),reader.read({maxBytes:3})])
    const r=p.stdout.reader({cursor:5})
    const [x,y]=await Promise.all([r.read({maxBytes:3}),r.read({maxBytes:2})])
    const rest = []
    for await (const data of r) rest.push(...data)
    const stderr = await p.stderr.reader().read()
    return [before.parts[0].text,a.parts[0].text,b.parts[0].text,b.eof,(await reader.read()).parts,
      String.fromCharCode(...x.data,...y.data,...rest),stderr.status,
      (await p.content.reader().read()).parts[0].text]
  `,
      server,
    ),
    ["error", "abc", "def", true, [], "errorabcdef", "eof", "readyerrorabcdef"],
  );

  const display = yield* runtime.evaluate({
    code: 'text("中");image(file("pixel"));text("two");return 3',
  });
  yield* runtime.result(display);
  assert.deepEqual(
    yield* run(
      `
    const job=execution(input.id)
    const reader=job.content.reader()
    const wrong=await job.content.reader({cursor:input.wrong}).read().catch(e=>e.message)
    const error=await reader.read({maxBytes:2}).catch(e=>e.message)
    const a=await reader.read({maxBytes:4})
    const saved=reader.cursor
    const small=await reader.read({maxBytes:1}).catch(e=>e.message)
    const unchanged=saved===reader.cursor
    const b=await reader.read()
    return [wrong.includes("cursor"),error.includes("UTF-8"), a.parts[0].text,a.eof,
      small.includes("maxBytes"),unchanged,b.parts,b.eof,await job.result()]
  `,
      { id: display, wrong: server.cursor },
    ),
    [
      true,
      true,
      "中",
      false,
      true,
      true,
      [
        {
          type: "reference",
          reference: { type: "image", source: { type: "file", path: "pixel" } },
        },
        { type: "text", text: "two" },
      ],
      true,
      3,
    ],
  );

  const tiny = yield* makeRuntime({ limits: { historyBytes: 32_768 } });
  const noisy = yield* tiny.spawn({ executable: "bash", args: ["-c", "head -c 100000 /dev/zero"] });
  yield* tiny.result(noisy);
  const check = yield* tiny.evaluate({
    input: noisy,
    code: `
    const job=execution(input)
    const update=await job.content.reader().read()
    const failure=await job.stdout.reader().read().catch(e=>e.name)
    const full=await job.stdout.text().catch(e=>e.name)
    return [update.omittedBytes>0, failure, full]
  `,
  });
  assert.deepEqual(yield* tiny.result(check), {
    status: "succeeded",
    value: json([true, "OutputExpired", "OutputExpired"]),
  });
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
