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

  // One page can hold several records. A cursor resumes at the logical
  // boundary, even after an unsuccessful exact read or a decoding error.
  assert.deepEqual(
    yield* run(String.raw`
    const s = (await bash("printf 'Aé\\r\\nB🌿::end'")).output
    const r = s.reader()
    const first = await r.readLine()
    const cursor = r.cursor
    const pair = await Promise.all([r.readUntil("::"), r.readLine()])
    const b = s.reader({cursor})
    const short = await b.readExactly(32).then(()=>false,()=>true)
    const unchanged = b.cursor
    return [first,cursor,pair,short,unchanged,[...await b.readExactly(5)],await r.readLine()]
  `),
    ["Aé\r\n", 5, ["B🌿::", "end"], true, 5, [66, 240, 159, 140, 191], null],
  );
  assert.deepEqual(
    yield* run(String.raw`
    const s = (await bash("printf 'ok\\n\\377\\n'")).output
    const r = s.reader()
    const ok = await r.readLine()
    const failed = await r.readLine().then(()=>false,()=>true)
    return [ok,failed,r.cursor,Array.from(await s.reader({cursor:r.cursor}).readExactly(2))]
  `),
    ["ok\n", true, 3, [255, 10]],
  );
  assert.deepEqual(
    yield* run(String.raw`
    const s = (await bash("printf 'null\\r\\nBAD\\nlast'")).output
    const it = s.jsonLines()
    const first = await it.next()
    const invalid = await it.next().then(()=>false,()=>true)
    const rest = []
    for await (const line of s.lines({cursor:it.cursor})) rest.push(line)
    return [first,invalid,it.cursor,rest]
  `),
    [{ done: false, value: null }, true, 6, ["BAD", "last"]],
  );

  // A checkpoint bounds the current bytes without consuming an unfinished
  // character. The next reader must see that complete character exactly once.
  assert.deepEqual(
    yield* run(String.raw`
    const p = await connect("printf '\\303\\251\\360\\237'; read x; printf '\\214\\277\\n'")
    const r = p.stdout.byteReader()
    while (r.cursor < 4) await r.read()
    const checkpoint = await p.stdout.checkpoint()
    const snapshot = await p.stdout.snapshot()
    const line = await snapshot.reader().readLine()
    await p.stdin.end("go\n")
    return [checkpoint, line, await p.stdout.reader({cursor:checkpoint.cursor}).readLine()]
  `),
    [{ text: "é", cursor: 2, byteLength: 4, eof: false }, null, "🌿\n"],
  );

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
    await p.output.pipeTo(q.stdin)
    return Array.from(await q.stdout.bytes())
  `),
    [0, 255, 42],
  );

  // Several lines can be prefetched. Mix immediate and parked operations on
  // a single reader. Check failures and concurrent reads.
  assert.deepEqual(
    yield* run(String.raw`
    const p=await connect("printf 'first\\n2\\n3\\n'; read x; printf '4\\n5\\n'")
    const r=p.stdout.reader()
    const first=await r.readLine()
    const a=r.readUntil("4\n"), b=r.readLine(), c=r.readLine()
    await p.stdin.end("go\n")
    return [first,...await Promise.all([a,b,c]),r.cursor]
  `),
    ["first\n", "2\n3\n4\n", "5\n", null, 14],
  );
  assert.deepEqual(
    yield* run(String.raw`
    const p=await bash("printf '0\\n1\\nnull\\nBAD\\n3'")
    await p.result()
    const r=p.output.jsonLines()
    const once=await r.next()
    const pair=await Promise.all([r.next(),r.next()])
    const errors=await Promise.all([r.next(),r.next()].map(q=>q.then(()=>false,()=>true)))
    return [once,pair,errors,r.cursor]
  `),
    [
      { done: false, value: 0 },
      [
        { done: false, value: 1 },
        { done: false, value: null },
      ],
      [true, true],
      9,
    ],
  );
  assert.deepEqual(
    yield* run(String.raw`
    const p=await bash("printf 'a\\nb\\nc\\nd\\n'")
    const r=p.output.reader()
    await r.readLine()
    const a=r.readExactly(2), b=r.readUntil("c\n"), c=r.readLine(), d=r.readLine()
    return [String(await a),await b,await c,await d,r.cursor]
  `),
    ["98,10", "c\n", "d\n", null, 8],
  );
  // Option access may re-enter this reader. The outer read must have
  // reserved its place before a getter can start another operation.
  assert.deepEqual(
    yield* run(String.raw`
    const p=await bash("printf 'ab\\nc\\n'")
    await p.result()
    const r=p.output.textReader()
    let other
    const a=await r.read({get maxBytes(){ other ??= r.readLine(); return 1 }})
    const b=await other
    const c=await r.readLine()
    return [a.data,b,c,r.cursor]
  `),
    ["a", "b\n", "c\n", 5],
  );

  // The byte delimiter crosses a page boundary. Snapshot its bytes before
  // a caller can reuse the buffer, then switch to text at the same cursor.
  assert.deepEqual(
    yield* run(`
    const data=await spawn({runtime:"quickjs",code:"const b = new Uint8Array(65543); b.set([255,0,255,0,1,65,10,254,1],65534); return b"})
    const r=byteSource({type:"result",id:data.id}).reader()
    const sep=Uint8Array.of(255,0,1)
    const reading=r.readUntil(sep)
    sep.fill(0)
    const frame=await reading
    const line=await r.readLine()
    const rest=await r.readUntil(Uint8Array.of(10))
    return [frame.length,[...frame.slice(-5)],line,[...rest],r.cursor,await r.readUntil(sep)]
  `),
    [65_539, [255, 0, 255, 0, 1], "A\n", [254, 1], 65_543, null],
  );

  const fs = yield* FileSystem.FileSystem;
  const path = yield* fs.makeTempFileScoped();
  yield* fs.writeFileString(path, "a".repeat(65_535) + "xyx\n" + "é".repeat(524_288));
  const saved = yield* run(
    `
    const r = file(input).reader()
    const text = await r.readUntil("xyx")
    if (text.length!==65538) throw Error("wrong delimiter")
    return r.cursor
  `,
    path,
  );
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
    const r=source.reader()
    return [Array.from(await r.readExactly(2)),Array.from(await r.readExactly(1)),r.cursor]
  `,
      producer,
    ),
    [[0, 255], [42], 3],
  );

  assert.deepEqual(
    yield* run(String.raw`
    const s = (await bash("printf 'x\\nαβz'")).output
    const r=s.textReader()
    const first=await r.readLine()
    const chunk=await r.read({maxBytes:3})
    return [first,chunk.data,r.cursor,await r.readUntil("z"),await r.read()]
  `),
    ["x\n", "α", 4, "βz", { status: "eof" }],
  );

  assert.deepEqual(
    yield* run(String.raw`
    const s = (await bash("printf 'x\\n\\377Y:'")).output
    const r = s.reader()
    return [await r.readLine(), Array.from(await r.readExactly(1)), await r.readUntil(":"), r.cursor]
  `),
    ["x\n", [255], "Y:", 5],
  );

  // A timeout retires the read itself. A future record cannot be stolen
  // by a losing promise, and a partial record stays available for retry.
  assert.deepEqual(
    yield* run(String.raw`
    const p = await connect(["cat"], {label:"frames"})
    await p.stdin.write("α")
    const r = (await lookup("frames")).stdout.reader()
    await p.stdout.reader().readExactly(2)
    const line = await r.readLine({waitMs:5}).catch(e => e.name)
    const exact = await r.readExactly(3,{waitMs:0}).catch(e => e.name)
    const until = await r.readUntil("::",{waitMs:1}).catch(e => e.name)
    const before = r.cursor
    const next = r.readLine()
    await p.stdin.end("\nB\n")
    return [line, exact, until, before, await next, await r.readLine(), r.cursor, await r.readLine()]
  `),
    ["TimeoutError", "TimeoutError", "TimeoutError", 0, "α\n", "B\n", 5, null],
  );

  assert.deepEqual(
    yield* run(String.raw`
    const p = await connect(["cat"])
    const r = p.stdout.reader()
    await p.stdin.write(new Uint8Array([0xe4]))
    await p.stdout.reader().readExactly(1)
    const cut = await p.stdout.snapshot()
    const first = await r.readText({waitMs:0})
    const cutReader = cut.reader()
    const line = await cutReader.readLine()
    await p.stdin.end(new Uint8Array([0xb8,0xad,10,255,1,2]))
    const full = await r.readLine()
    const bad = await r.readLine().catch(e=>e.name)
    const short = await r.readExactly(4).catch(e=>e.message)
    const cursor = r.cursor
    const raw = await r.readBytes()
    return [first.status, line, cutReader.cursor, full, bad, short, cursor, [...raw.data], r.cursor]
  `),
    ["pending", null, 0, "中\n", "TypeError", "Unexpected EOF", 4, [255, 1, 2], 7],
  );

  // A failed read or JSON parse must not poison the queue. Text and bytes
  // share exactly one position even when more records are already buffered.
  assert.deepEqual(
    yield* run(String.raw`
    const p = await bash("printf 'ok\\n\\377\\nbye\\n'")
    const r = p.output.reader()
    const first = await r.readLine()
    const bad = r.readLine().catch(e=>e.name)
    const body = r.readExactly(2)
    const last = r.readLine()
    return [first, await bad, [...await body], await last, r.cursor]
  `),
    ["ok\n", "TypeError", [255, 10], "bye\n", 9],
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

  // File readers keep the first unread offset even after fetching a page
  // with multiple records and reject stale cursors after replacement.
  yield* fs.writeFileString(path, "a\nb\n");
  const cursor = yield* run(
    `
    const r=file(input).reader()
    await r.readLine()
    return r.cursor
  `,
    path,
  );
  assert.deepEqual(
    yield* run(
      `
    const r=file(input.path).reader({cursor:input.cursor})
    return [r.cursor.offset, await r.readLine(), r.cursor.offset]
  `,
      { path, cursor },
    ),
    [2, "b\n", 4],
  );
});

await runScenario(scenario);
