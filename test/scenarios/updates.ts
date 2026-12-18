import assert from "node:assert/strict";
import { Effect } from "effect";
import { json } from "../../src/execution/result.js";
import { platform } from "../../src/platform.js";
import { makeRuntime } from "../../src/runtime.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* makeRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: number | null = null) {
    const result = yield* runtime.result(yield* runtime.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });

  assert.deepEqual(
    yield* run(`
    const p = await bash("printf ok; exit 7")
    const rest = await p.next()
    return [p.output, p.chunk, rest.chunk, rest.eof, rest.exitCode, await p.result()]
  `),
    ["ok", "ok", "", true, 7, { exitCode: 7 }],
  );

  assert.deepEqual(
    yield* run(String.raw`
    const job = await bash("printf '\\377' >&2")
    const err = job.stderr.reader()
    const first = await err.read()
    return [job.lossy, job.output === undefined, [...first.data], (await err.read()).status]
  `),
    [true, true, [255], "eof"],
  );

  // Wait for the first stream before allowing the second to write. Pipes
  // otherwise have no guaranteed ordering relative to one another.
  const mixed = yield* run(`
    const p = await bash("printf out; exec 1>&-; read -r line; printf err >&2; exec 2>&-; read -r line", {
      stdin: { type: "interactive" }, waitMs: 0
    })
    const reader = p.combined.reader()
    const first = await reader.read()
    const prefix = await snapshot(p.combined)
    await write(p.id, "continue\\n")
    const second = await reader.read()
    const end = await reader.read({waitMs: 1000})
    const state = await p.observe()
    await write(p.id, "finish\\n")
    await p.result()
    const replay = await bash("cat", {stdin: prefix})
    return [p.id, String.fromCharCode(...first.data), String.fromCharCode(...second.data),
      end.status, state.status, replay.output, p.chunk + (await p.next()).chunk]
  `);
  assert.ok(Array.isArray(mixed) && typeof mixed[0] === "number");
  assert.deepEqual(mixed.slice(1), ["out", "err", "eof", "running", "out", "outerr"]);
  assert.deepEqual(
    yield* run(
      `
      const p = execution(input)
      const replay = await bash("cat", {stdin: p.combined})
      const copy = await p.combined.reader().read()
      return [replay.output, String.fromCharCode(...copy.data), (await p.next()).chunk]
    `,
      mixed[0],
    ),
    ["outerr", "outerr", ""],
  );

  const server = yield* run(`
    const p = await bash("printf ready; cat; exit 9", {stdin:{type:"interactive"},waitMs:0})
    const startup = p.chunk || (await p.next()).chunk
    if (startup !== "ready") throw Error(startup)
    return p.id
  `);
  assert.ok(typeof server === "number");
  assert.deepEqual(
    yield* run(
      `
    const job=execution(input)
    const snapshotReader=(await snapshot(job.stdout)).reader()
    const liveReader=job.stdout.reader()
    const first = await snapshotReader.read()
    const copy = await liveReader.read()
    const pending = await liveReader.read({waitMs:5})
    const eof = await snapshotReader.read()
    return [String.fromCharCode(...first.data),String.fromCharCode(...copy.data),pending.status,eof.status,liveReader.cursor,(await job.next({waitMs:0})).chunk]
  `,
      server,
    ),
    ["ready", "ready", "pending", "eof", 5, ""],
  );

  const failed = yield* runtime.evaluate({
    input: server,
    code: `
    const job=execution(input)
    const waiting=job.next()
    const bytes=job.stdout.reader({cursor:5}).read()
    await write(input, "error")
    const {chunk}=await waiting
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
    const p = execution(input)
    const before = await p.next({waitMs:0})
    await write(input,"abcdef")
    await close(input)
    await p.result()
    const [a,b] = await Promise.all([p.next({maxBytes:3}),execution(input).next({maxBytes:3})])
    const r=p.stdout.reader({cursor:5})
    const [x,y]=await Promise.all([r.read({maxBytes:3}),r.read({maxBytes:2})])
    const rest = []
    for await (const data of r) rest.push(...data)
    const stderr = await p.stderr.reader().read()
    return [before.chunk,[a.chunk,b.chunk].sort(),(await p.next()).chunk,
      String.fromCharCode(...x.data,...y.data,...rest),stderr.status,
      String.fromCharCode(...(await p.observe()).output.data)]
  `,
      server,
    ),
    ["", ["abc", "def"], "", "errorabcdef", "eof", "readyerrorabcdef"],
  );
  assert.equal((yield* runtime.makeConsumer().next(server)).chunk, "readyerrorabcdef");

  const display = yield* runtime.evaluate({
    code: 'text("one");image(file("pixel"));text("two");return 3',
  });
  yield* runtime.result(display);
  assert.deepEqual(
    yield* run(
      `
    const job=execution(input)
    const a=await job.next()
    const b=await job.next()
    const c=await job.next()
    return [a.chunk,a.eof,b.reference,c.chunk,c.eof,await job.result()]
  `,
      display,
    ),
    ["one", false, { type: "image", source: { type: "file", path: "pixel" } }, "two", true, 3],
  );

  const tiny = yield* makeRuntime({ limits: { historyBytes: 32_768 } });
  const noisy = yield* tiny.spawn({ executable: "bash", args: ["-c", "head -c 100000 /dev/zero"] });
  yield* tiny.result(noisy);
  const check = yield* tiny.evaluate({
    input: noisy,
    code: `
    const job=execution(input)
    const update=await job.next()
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
