import assert from "node:assert/strict";
import { Deferred, Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const host = yield* testRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* host.result(yield* host.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", code + JSON.stringify(result));
    assert.equal(result.value.type, "json");
    return result.value.value;
  });

  // Multiple handles in one script share the order of queued stdin writes.
  assert.deepEqual(
    yield* run(String.raw`
    const p = await connect(["cat"])
    const bytes = new Uint8Array([0,255])
    const sent = p.stdin.write(bytes)
    bytes[1] = 2
    await Promise.all([sent, p.stdin.write("é"), execution(p.id).stdin.end("!")])
    return Array.from(await p.stdout.bytes())
  `),
    [0, 255, 195, 169, 33],
  );
  assert.equal(
    yield* run(`
    const p = await connect("sleep .25; wc -c")
    const data = new Uint8Array(65536)
    for (let i=0;i<40;i++) await p.stdin.write(data)
    await p.stdin.end()
    return Number(await p.stdout.text())
  `),
    40 * 65_536,
  );
  assert.deepEqual(
    yield* run(`
    const q = await connect(["cat"])
    const p = await bash("cat", {stdin:new Uint8Array([0,255,42])})
    for await (const bytes of p.output.byteReader()) await q.stdin.write(bytes)
    await q.stdin.end()
    return Array.from(await q.stdout.bytes())
  `),
    [0, 255, 42],
  );

  // Option access may re-enter this reader. The outer read must have
  // reserved its place before a getter can start another operation.
  assert.deepEqual(
    yield* run(String.raw`
    const p=await bash("printf 'ab\\nc\\n'")
    await p.result()
    const r=p.output.textReader()
    let other
    const a=await r.read({get maxBytes(){ other ??= r.read({maxBytes:2}); return 1 }})
    const b=await other
    const c=await r.read()
    return [a.data,b.data,c.data,r.cursor]
  `),
    ["a", "b\n", "c\n", 5],
  );

  const fs = yield* FileSystem.FileSystem;
  const path = yield* fs.makeTempFileScoped();
  yield* fs.writeFileString(path, "a".repeat(65_535) + "é".repeat(524_289));
  const saved = yield* run(
    `
    const r = file(input).textReader()
    await r.read()
    return r.cursor
  `,
    path,
  );
  assert.partialDeepStrictEqual(saved, { offset: 65_535 });
  assert.equal(
    yield* run(
      `
    const r = file(input.path).textReader({cursor:input.saved})
    let n=0
    for await (const part of r) n+=part.length
    return n
  `,
      { path, saved },
    ),
    524_289,
  );
  yield* fs.writeFileString(path, "short");
  assert.match(
    String(
      yield* run(
        `
    return file(input.path).textReader({cursor:input.saved}).read().catch(e=>e.message)
  `,
        { path, saved },
      ),
    ),
    /FileChanged/,
  );

  const release = yield* Deferred.make<void>();
  const producer = yield* host.evaluate(
    { code: "await hold();return new Uint8Array([0,255,42])" },
    { hold: () => Effect.as(Deferred.await(release), null) },
  );
  assert.equal(
    yield* run(
      `
    return (await byteSource({type:"result",id:input}).byteReader().read({waitMs:0})).status
  `,
      producer,
    ),
    "pending",
  );
  yield* Deferred.succeed(release, undefined);
  assert.deepEqual(
    yield* run(
      `
    const source=byteSource({type:"result",id:input})
    const r=source.byteReader()
    return [[...(await r.read({maxBytes:2})).data],[...(await r.read()).data],r.cursor]
  `,
      producer,
    ),
    [[0, 255], [42], 3],
  );

  // A poll leaves a partial character available. The next queued read
  // must wait for its continuation and return it only once.
  assert.deepEqual(
    yield* run(String.raw`
    const p = await connect(["cat"])
    const r = p.stdout.textReader()
    await p.stdin.write(Uint8Array.of(65,240,159))
    const b = p.stdout.byteReader()
    while (b.cursor < 3) await b.read()
    const cut = await p.stdout.bytesSnapshot()
    const head = await r.read()
    const idle = await r.read({waitMs:0})
    const offset = r.cursor
    const pending = r.read({maxBytes:4})
    const rest = r.read()
    await p.stdin.end(Uint8Array.of(140,191,66))
    return [head.data, idle.status, offset, [...await cut.bytes()], (await pending).data,
      (await rest).data,r.cursor,(await r.read()).status]
  `),
    ["A", "pending", 1, [65, 240, 159], "🌿", "B", 6, "eof"],
  );

  // Retry with a smaller bound after a decode error. Raw byte access
  // starts at its own position and never advances the text reader.
  assert.deepEqual(
    yield* run(String.raw`
    const p=await bash("printf 'ok\\377'")
    await p.result()
    const r=p.output.textReader()
    const bad=r.read().catch(e=>e.name)
    const good=r.read({maxBytes:2})
    const err=await bad
    const data=await good
    const invalid=await r.read().catch(e=>e.name)
    const raw=await p.output.byteReader({cursor:r.cursor}).read()
    return [err,data.data,invalid,r.cursor,[...raw.data]]
  `),
    ["TypeError", "ok", "TypeError", 2, [255]],
  );

  assert.deepEqual(
    yield* run(String.raw`
    const p = await connect("read x; printf '%s' \"$x\"")
    const sink = p.stdin
    const fail = promise => promise.then(()=>false, e=>e.message.includes("closed"))
    const oversized = await sink.end(new Uint8Array(65537)).catch(e=>e.name)
    await Promise.all([sink.end("once\n"), sink.close(), execution(p.id).stdin.close()])
    await p.result()
    await execution(p.id).stdin.close()
    const q = await bash("true")
    return [oversized, await p.stdout.text(), await fail(sink.write("more")),
      await fail(sink.end("once\n")), await fail(q.stdin.close()),
      await execution(10000000).stdin.close().then(()=>false,()=>true)]
  `),
    ["RangeError", "once", true, true, true, true],
  );
});

await runScenario(scenario);
