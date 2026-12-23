import assert from "node:assert/strict";
import { Deferred, Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { makeResources } from "#agent/resources.js";
import { json } from "#agent/execution/result.js";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* testRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* runtime.result(yield* runtime.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });

  assert.deepEqual(
    yield* run(`
    const p = await bash("printf ok; exit 7")
    const exit = await p.result()
    return [(await p.status()).streams,Object.keys(p), JSON.stringify(p) === JSON.stringify({id:p.id}),
      (await p.status()).status, await p.output.text(), exit, await p.result()]
  `),
    ["merged", ["id"], true, "succeeded", "ok", { exitCode: 7 }, { exitCode: 7 }],
  );
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  assert.equal(
    yield* run(
      `
    const build = await bash("printf ready > artifact", {cwd:input})
    if ((await build.result()).exitCode !== 0) throw Error("build failed")
    const test = await bash("cat artifact", {cwd:input})
    return test.output.text()
  `,
      cwd,
    ),
    "ready",
  );
  assert.deepEqual(
    yield* run(String.raw`
    const job = await bash("printf '\\377' >&2")
    const err = job.output.byteReader()
    const first = await err.read()
    return [(await job.content.reader().read()).parts, [...first.data], (await err.read()).status]
  `),
    [[{ type: "text", text: "�", lossy: true }], [255], "eof"],
  );

  assert.deepEqual(
    yield* run(String.raw`
    const p = await bash("printf '\\344'; read -r line; printf '!' >&2; read -r line; printf '\\270\\255'; read -r line", {stderr:"separate",stdin:{type:"interactive"}})
    const raw = p.stdout.byteReader()
    const r = p.stdout.textReader()
    const first = await raw.read()
    const pending = await r.read({waitMs:5})
    const small = await r.read({maxBytes:1}).catch(e=>e.message)
    const before = r.cursor
    const display = p.content.reader()
    const waiting = r.read()
    const notice = display.read()
    await p.stdin.write("go\n")
    const err = await p.stderr.textReader().read()
    const diagnostic = await notice
    const follow = p.content.reader({cursor:display.cursor})
    await p.stdin.write("go\n")
    const text = await waiting
    const message = await follow.read()
    const live = await p.status()
    const resumed = p.stdout.textReader({cursor:r.cursor})
    const idle = await resumed.read({waitMs:0})
    await p.stdin.close()
    await p.result()
    const bytes = [...first.data]
    for await (const chunk of raw) bytes.push(...chunk)
    return [pending,small.includes("maxBytes"),before,text,live.status,live.streams,r.cursor,err.data,idle,await resumed.read(),bytes,diagnostic.parts,message.parts,(await follow.read()).eof]
  `),
    [
      { status: "pending" },
      true,
      0,
      { status: "data", data: "中" },
      "running",
      "separate",
      3,
      "!",
      { status: "pending" },
      { status: "eof" },
      [228, 184, 173],
      [{ type: "text", stream: "stderr", text: "!" }],
      [{ type: "text", stream: "stdout", text: "中" }],
      true,
    ],
  );

  assert.deepEqual(
    yield* run(String.raw`
    const p = await bash("printf '\\357\\273\\277go:\\311'; read -r line; printf '\\231\\312\\203'; read -r line", {stdin:{type:"interactive"}})
    const reader = p.output.byteReader()
    const decoder = new TextDecoder("utf-8", {fatal:true})
    async function readThrough(end) {
      let value = ""
      while (reader.cursor < end) {
        const chunk = await reader.read({maxBytes:1})
        if (chunk.status !== "data") throw Error("Unexpected end of output")
        value += decoder.decode(chunk.data, {stream:true})
      }
      return value
    }
    const first = await readThrough(7)
    await p.stdin.write("go\n")
    const rest = await readThrough(10) + decoder.decode()
    const live = await p.status()
    await p.stdin.close()
    await p.result()
    const encoder = new TextEncoder()
    const target = new Uint8Array(3)
    return [first, rest, live.status, [...encoder.encode(rest)], encoder.encodeInto(rest, target), [...target]]
  `),
    ["go:", "əʃ", "running", [201, 153, 202, 131], { read: 1, written: 2 }, [201, 153, 0]],
  );

  for (const byte of [255, 228]) {
    assert.deepEqual(
      yield* run(
        String.raw`
      const p=await bash("printf '\\"+input.toString(8)+"'")
      await p.result()
      const r=p.output.textReader()
      const failure=await r.read().catch(e=>[e.name,e.message])
      return [failure,r.cursor,[...await p.output.bytes()],(await p.content.reader().read()).parts]
    `,
        byte,
      ),
      [["TypeError", "Invalid UTF-8"], 0, [byte], [{ type: "text", text: "�", lossy: true }]],
    );
  }

  // Wait for the first stream before allowing the second to write.
  assert.deepEqual(
    yield* run(`
    const p = await bash("printf out; exec 1>&-; read -r line; printf err >&2; exec 2>&-; read -r line", {
      stdin: { type: "interactive" }
    })
    const reader = p.output.byteReader()
    const first = await reader.read()
    const prefix = await p.output.bytesSnapshot()
    await p.stdin.write("continue\\n")
    const second = await reader.read()
    const end = await reader.read({waitMs: 1000})
    const content = await p.content.reader().read()
    const state = await p.status()
    await p.stdin.write("finish\\n")
    await p.result()
    const replay = await bash("cat", {stdin: prefix})
    const full = await bash("cat", {stdin: p.output})
    return [String.fromCharCode(...first.data), String.fromCharCode(...second.data),
      end.status, content.eof, state.status, await replay.output.text(),
      content.parts[0].text, await full.output.text()]
  `),
    ["out", "err", "eof", true, "running", "out", "outerr", "outerr"],
  );

  const server = yield* run(`
    const p = await bash("printf ready; cat; exit 9", {stderr:"separate",stdin:{type:"interactive"}})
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
    const snapshotReader=(await job.stdout.bytesSnapshot()).byteReader()
    const liveReader=job.stdout.byteReader()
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
    const bytes=job.stdout.byteReader({cursor:5}).read()
    await job.stdin.write("error")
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
    await p.stdin.write("abcdef")
    await p.stdin.close()
    await p.result()
    const [a,b] = await Promise.all([reader.read({maxBytes:3}),reader.read({maxBytes:3})])
    const r=p.stdout.byteReader({cursor:5})
    const [x,y]=await Promise.all([r.read({maxBytes:3}),r.read({maxBytes:2})])
    const rest = []
    for await (const data of r) rest.push(...data)
    const stderr = await p.stderr.byteReader().read()
    return [before.parts[0].text,a.parts[0].text,b.parts[0].text,b.eof,(await reader.read()).parts,
      String.fromCharCode(...x.data,...y.data,...rest),stderr.status,
      (await p.content.reader().read()).parts[0].text]
  `,
      server,
    ),
    ["error", "abc", "def", true, [], "errorabcdef", "eof", "readyerrorabcdef"],
  );

  const display = yield* runtime.evaluate({
    code: 'text("中");displayImage(file("pixel"));text("two");return 3',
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

  const resources = makeResources({ historyBytes: 32_768 });
  const tiny = yield* testRuntime({ resources });
  const other = yield* testRuntime({ resources });
  const noisy = yield* tiny.spawn({ executable: "printf", args: ["hello"] });
  yield* tiny.result(noisy);
  yield* other.result(
    yield* other.spawn({ executable: "head", args: ["-c", "100000", "/dev/zero"] }),
  );
  const check = yield* tiny.evaluate({
    input: noisy,
    code: `
    const job=execution(input)
    const update=await job.content.reader().read()
    const failure=await job.stdout.byteReader().read().catch(e=>e.name)
    const full=await job.stdout.text().catch(e=>e.name)
    return [update.omittedBytes, failure, full, await job.stdout.textReader().read().catch(e=>e.name)]
  `,
  });
  assert.deepEqual(yield* tiny.result(check), {
    status: "succeeded",
    value: json([5, "OutputExpired", "OutputExpired", "OutputExpired"]),
  });
});

await runScenario(scenario);
