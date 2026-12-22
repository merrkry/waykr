import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import { ExecutionExpired, ExecutionRunning, ResultExpired } from "#agent/execution/supervisor.js";
import { json } from "#agent/execution/result.js";
import { renderImage } from "#agent/image.js";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* testRuntime();
  const run = Effect.fnUntraced(function* (code: string) {
    const outcome = yield* runtime.result(yield* runtime.evaluate({ code }));
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome));
    return outcome.value.value;
  });

  assert.match(String(yield* run('return api("bash")')), /Promise<ProcessJob>/);
  assert.match(String(yield* run('return api("Output")')), /interface Output/);
  const content = String(yield* run('return api("ContentReader.read()")'));
  assert.match(content, /Promise<ContentChunk<R>>/);
  assert.doesNotMatch(content, /Uint8Array|read\(stream/);
  const bytes = String(yield* run('return api("Reader.read")'));
  assert.match(bytes, /readExactly\(length:number/);
  assert.doesNotMatch(bytes, /ContentChunk|read\(stream/);
  assert.match(String(yield* run('return api("Output.byteReader")')), /cursor\?:C/);
  assert.match(String(yield* run('return api("Content.reader")')), /cursor\?: string/);
  assert.match(String(yield* run('return api("reader")')), /Content\.reader.*Readable\.reader/);
  assert.match(String(yield* run('return api("RecordReader.readLine")')), /TimeoutError/);
  assert.match(String(yield* run('return api("Reader.readUntil")')), /delimiter:string/);
  assert.match(String(yield* run('return api("FileSource.reader")')), /RecordReader/);
  assert.match(String(yield* run('return api("lookup")')), /original ID/);
  assert.match(String(yield* run('return api("Sink.end")')), /last chunk/);
  assert.match(String(yield* run('return api("return")')), /BigInt/);
  assert.match(String(yield* run('return api("Reader")')), /interface Reader/);
  assert.match(String(yield* run('return api("read")')), /ContentReader\.read/);
  assert.match(String(yield* run('return api("ProcessJob.content")')), /interface Content/);
  assert.match(String(yield* run('return api("FileSource.text")')), /text\(\): Promise<string>/);
  assert.match(String(yield* run('return api("Output.textReader")')), /Reader<string,C>/);
  assert.match(String(yield* run('return api("unknown.bash")')), /No matching/);

  const self = `
    const job = execution((await list()).at(-1).id)
    const errors = await Promise.all([job.result(), job.outcome()].map(p => p.catch(e => e.message)))
    return [(await job.status()).status, ...errors]
  `;
  for (const start of [
    runtime.evaluate({ code: self }),
    runtime.evaluate({ code: self, useReservedSlot: true }),
  ]) {
    const id = yield* start;
    const outcome = yield* runtime.result(id).pipe(Effect.timeout(2000));
    assert.equal(outcome.status, "succeeded");
    const error = "Waykr.input: A script cannot wait for its own result (execution " + id + ")";
    assert.deepEqual(outcome.value, json(["running", error, error]));
  }

  const lost = yield* runtime.evaluate({
    code: `
    const p = await bash("cat", {stdin: {type:"interactive"}})
    if ((await p.status()).status !== "running" || "missing" in p) throw Error("expected pending")
    text(p.missing)
  `,
  });
  const failure = yield* runtime.result(lost);
  assert.equal(failure.status, "failed");
  assert.match(JSON.stringify(failure.error), /text\(\).*undefined.*list\(\).*execution\(id\)/);
  assert.equal(
    yield* run(`
    const {id} = (await list()).find(x=>x.kind==="process")
    const job = execution(id)
    await job.stdin.write("hello")
    await job.stdin.close()
    await job.result()
    return (await job.content.reader().read()).parts[0].text
  `),
    "hello",
  );
  assert.deepEqual(
    yield* run(`
    const {id} = (await list()).find(x=>x.kind==="process")
    const p = execution(id)
    const q = await bash("cat", {stdin: await p.output.snapshot()})
    const r = await bash("cat", {stdin: q.output})
    return [await p.output.text(), await q.output.text(), await r.output.text()]
  `),
    ["hello", "hello", "hello"],
  );

  assert.deepEqual(
    yield* run(`
    const p = await bash("printf a中b; printf err >&2; exit 9",{stderr:"separate"})
    const exit = await p.result()
    const r = p.stdout.textReader()
    const first = await r.read({maxBytes: 2})
    const rest = await p.stdout.textReader({cursor:r.cursor}).read()
    const err = await p.stderr.byteReader().read()
    return [exit.exitCode,first.data,rest.data,[...err.data],await execution(p.id).result()]
  `),
    [9, "a", "中b", [101, 114, 114], { exitCode: 9 }],
  );

  const named = yield* runtime.evaluate({
    label: "group",
    code: `
      const child = await spawn({runtime:"quickjs", label:"subtask", code:"return 42"})
      await spawn({runtime:"process", label:"worker", executable:"cat", stdin:{type:"interactive"}})
      await bash("printf first", {label:"log"})
      return [(await lookup("group")).id, child.id]
    `,
  });
  assert.equal((yield* runtime.result(named)).status, "succeeded");
  assert.deepEqual(
    yield* run(`
      const root = await lookup("group")
      const children = (await list()).filter(job => job.parentId === root.id)
      const parents = await Promise.all(children.map(async job =>
        (await execution(job.id).status()).parentId))
      return ["parentId" in await root.status(), children.map(job => job.label), parents]
    `),
    [false, ["subtask", "worker", "log"], [named, named, named]],
  );
  assert.deepEqual(
    yield* run(`
    const worker = await lookup("worker")
    const old = await lookup("log")
    const [parent, child] = await (await lookup("group")).result()
    const value = await (await lookup("subtask")).result()
    const preview = (await worker.status()).preview
    await worker.cancel()
    const outcome = await worker.outcome()
    let duplicate = false
    try { await bash("printf duplicate", {label:"log"}) }
    catch (error) { duplicate = error.message.includes("already in use") }
    const original = await old.output.text()
    await old.result()
    await old.release()
    const next = await bash("printf second", {label:"log"})
    return [parent, child === (await lookup("subtask")).id, value, preview, outcome.status,
            duplicate, original, old.id !== next.id, next.id === (await lookup("log")).id,
            (await list()).some(x => x.preview === "printf duplicate")]
  `),
    [named, true, 42, "cat", "cancelled", true, "first", true, true, false],
  );

  const large = yield* runtime.evaluate({
    code: `
    const p = await bash("printf '%060000d' 0")
    const output=await p.output.text()
    text(output.length)
    return output
  `,
  });
  assert.deepEqual(yield* runtime.result(large), {
    status: "succeeded",
    value: json("0".repeat(60_000)),
  });
  const clipped = yield* runtime.observe(large, { maxBytes: 3 });
  assert.equal(new TextDecoder().decode(clipped.output?.data), "600");
  assert.equal(clipped.output?.eof, false);

  const invalid = yield* runtime.evaluate({ code: 'await bash("false", { waitMs: 0 })' });
  assert.equal((yield* runtime.result(invalid)).status, "failed");
  assert.equal(yield* run('return (await list()).some(p => p.preview === "false")'), false);

  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const path = dir + "/pixel";
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  yield* fs.writeFile(path, png);
  assert.match(
    String(
      yield* run(`
    const p = await bash("printf x")
    try { displayImage(p.output) } catch (error) { return error.message }
  `),
    ),
    /snapshot/,
  );
  const count = (yield* runtime.list()).length;
  const display = yield* runtime.evaluate({
    input: path,
    code: `
    const p = await bash("cat", {stdin:file(input)})
    await p.result()
    text("before")
    displayImage(await p.output.snapshot())
    displayImage(file(input))
    text("after")
    return p.id
  `,
  });
  const source = yield* runtime.result(display);
  assert.equal(source.status, "succeeded");
  const pid = source.value.value;
  assert.ok(typeof pid === "number");
  const page = Effect.fnUntraced(function* (offset: number) {
    const { output } = yield* runtime.observe(display, { offset });
    assert.ok(output);
    return output;
  });
  const first = yield* page(0);
  assert.equal(new TextDecoder().decode(first.data), "before");
  const snapshot = yield* page(first.next);
  const file = yield* page(snapshot.next);
  const last = yield* page(file.next);
  assert.equal(new TextDecoder().decode(last.data), "after");
  assert.ok(last.eof);
  assert.ok(snapshot.reference && file.reference);
  assert.deepEqual(file.reference, { type: "image", source: { type: "file", path } });
  assert.equal((yield* runtime.list()).length, count + 2);
  assert.deepEqual(
    yield* run(`
    const job=execution(${display})
    const {parts}=await job.content.reader().read()
    return parts[2].reference
  `),
    file.reference,
  );
  assert.deepEqual(yield* renderImage(runtime, snapshot.reference), {
    type: "image",
    mimeType: "image/png",
    data: new Uint8Array(png),
  });
  assert.equal((yield* renderImage(runtime, file.reference)).mimeType, "image/png");
  yield* runtime.release(pid);
  assert.ok(
    (yield* Effect.flip(renderImage(runtime, snapshot.reference))) instanceof ExecutionExpired,
  );
  yield* fs.writeFileString(path, "no longer an image");
  assert.match(String(yield* Effect.flip(renderImage(runtime, file.reference))), /Expected PNG/);
  assert.deepEqual(yield* runtime.result(display), source);
  assert.match(
    String(
      yield* Effect.flip(
        renderImage(runtime, { type: "image", source: { type: "file", path: "/dev/zero" } }),
      ),
    ),
    /exceeds 4 MiB/,
  );

  const largeFile = dir + "/large";
  yield* fs.writeFile(largeFile, new Uint8Array(2 * 1024 * 1024));
  const size = yield* runtime.evaluate({
    input: largeFile,
    code: `
    const child = await spawn({runtime:"quickjs",input,code:"return file(input)"})
    const link = await child.result()
    return Number(await (await bash("wc -c",{stdin:link})).output.text())
  `,
  });
  assert.deepEqual(yield* runtime.result(size), {
    status: "succeeded",
    value: json(2 * 1024 * 1024),
  });

  const fromResult = yield* runtime.evaluate({
    input: [...png],
    code: `
    const child = await spawn({runtime:"quickjs",input,code:"return new Uint8Array(input)"})
    const source = {type:"result", id:child.id}
    const size = await bash("wc -c", {stdin:source})
    displayImage(source)
    return Number(await size.output.text())
  `,
  });
  assert.deepEqual(yield* runtime.result(fromResult), {
    status: "succeeded",
    value: json(png.length),
  });
  const ref = (yield* runtime.observe(fromResult)).output?.reference;
  assert.ok(ref);
  assert.deepEqual((yield* renderImage(runtime, ref)).data, new Uint8Array(png));

  const tiny = yield* testRuntime({ limits: { resultBytes: png.length } });
  const producer = yield* tiny.evaluate({ input: [...png], code: "return new Uint8Array(input)" });
  yield* tiny.result(producer);
  const preview = yield* tiny.evaluate({
    input: producer,
    code: 'displayImage({type:"result", id:input})',
  });
  yield* tiny.result(preview);
  const retained = (yield* tiny.observe(preview)).output?.reference;
  assert.ok(retained);
  assert.ok((yield* Effect.flip(renderImage(tiny, retained))) instanceof ResultExpired);
  const active = yield* tiny.spawn({ executable: "cat", stdin: "interactive" });
  assert.ok(
    (yield* Effect.flip(
      renderImage(tiny, { type: "image", source: { type: "result", id: active } }),
    )) instanceof ExecutionRunning,
  );
  yield* tiny.shutdown;

  const live = yield* runtime.evaluate({
    code: `
    const p = await bash("echo $$; exec cat", {stdin: {type:"interactive"}})
    return Number(await (await bash("head -n 1", {stdin:p.output})).output.text())
  `,
  });
  const result = yield* runtime.result(live);
  assert.equal(result.status, "succeeded");
  const childPid = result.value.value;
  assert.ok(typeof childPid === "number" && childPid > 0);
  process.kill(childPid, 0);
  return childPid;
});

const pid = await runScenario(scenario);
assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
