import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import {
  ExecutionExpired,
  ExecutionRunning,
  ResultExpired,
} from "../../src/execution/supervisor.js";
import { json } from "../../src/execution/result.js";
import { renderImage } from "../../src/image.js";
import { makeRuntime } from "../../src/runtime.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* makeRuntime();
  const run = Effect.fnUntraced(function* (code: string) {
    const outcome = yield* runtime.result(yield* runtime.evaluate({ code }));
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome));
    return outcome.value.value;
  });

  assert.match(String(yield* run('return api("bash")')), /Promise<ProcessJob>/);
  assert.match(String(yield* run('return api("Output")')), /interface Output/);
  const content = String(yield* run('return api("ContentReader.read()")'));
  assert.match(content, /Promise<ContentChunk>/);
  assert.doesNotMatch(content, /Uint8Array|read\(stream/);
  const bytes = String(yield* run('return api("Reader.read")'));
  assert.match(bytes, /data: Uint8Array/);
  assert.doesNotMatch(bytes, /ContentChunk|read\(stream/);
  assert.match(String(yield* run('return api("Output.reader")')), /cursor\?: number/);
  assert.match(String(yield* run('return api("Content.reader")')), /cursor\?: string/);
  assert.match(String(yield* run('return api("reader")')), /Content\.reader, Readable\.reader/);
  assert.match(String(yield* run('return api("Reader")')), /interface Reader/);
  assert.match(String(yield* run('return api("read")')), /function read\(stream/);
  assert.match(String(yield* run('return api("ProcessJob.content")')), /interface Content/);
  assert.match(String(yield* run('return api("FileSource.text")')), /text\(\): Promise<string>/);
  assert.match(String(yield* run('return api("RangeOptions")')), /offset\?: number/);
  assert.match(String(yield* run('return api("unknown.bash")')), /No matching/);

  const lost = yield* runtime.evaluate({
    code: `
    const p = await bash("cat", {stdin: {type:"interactive"}})
    if ((await p.status()).status !== "running" || "output" in p) throw Error("expected pending")
    text(p.output)
  `,
  });
  const failure = yield* runtime.result(lost);
  assert.equal(failure.status, "failed");
  assert.match(JSON.stringify(failure.error), /text\(\).*undefined.*list\(\).*execution\(id\)/);
  assert.equal(
    yield* run(`
    const {id} = (await list()).find(x=>x.kind==="process")
    await write(id, "hello")
    await close(id)
    const job=execution(id)
    await job.result()
    return (await job.content.reader().read()).parts[0].text
  `),
    "hello",
  );
  assert.deepEqual(
    yield* run(`
    const {id} = (await list()).find(x=>x.kind==="process")
    const p = execution(id)
    const q = await bash("cat", {stdin: await snapshot(p.stdout)})
    const r = await bash("cat", {stdin: q.stdout})
    return [await p.combined.text(), await q.stdout.text(), await r.stdout.text()]
  `),
    ["hello", "hello", "hello"],
  );

  assert.deepEqual(
    yield* run(`
    const p = await bash("printf a中b; printf err >&2; exit 9")
    const exit = await p.result()
    const first = await read(p.stdout, {limit: 2})
    const rest = await read(p.stdout, {offset: first.next})
    const err = await read(p.stderr, {encoding:"base64"})
    return [exit.exitCode,first.text,rest.text,rest.eof,err.data,await execution(p.id).result()]
  `),
    [9, "a", "中b", true, "ZXJy", { exitCode: 9 }],
  );

  const large = yield* runtime.evaluate({
    code: `
    const p = await bash("printf '%060000d' 0")
    const output=await p.stdout.text()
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
  assert.equal(yield* run('return (await list()).some(p => p.label === "false")'), false);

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
    try { image(p.stdout) } catch (error) { return error.message }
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
    image(await snapshot(p.stdout))
    image(file(input))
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
    return Number(await (await bash("wc -c",{stdin:link})).stdout.text())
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
    image(source)
    return Number(await size.stdout.text())
  `,
  });
  assert.deepEqual(yield* runtime.result(fromResult), {
    status: "succeeded",
    value: json(png.length),
  });
  const ref = (yield* runtime.observe(fromResult)).output?.reference;
  assert.ok(ref);
  assert.deepEqual((yield* renderImage(runtime, ref)).data, new Uint8Array(png));

  const tiny = yield* makeRuntime({ limits: { resultBytes: png.length } });
  const producer = yield* tiny.evaluate({ input: [...png], code: "return new Uint8Array(input)" });
  yield* tiny.result(producer);
  const preview = yield* tiny.evaluate({
    input: producer,
    code: 'image({type:"result", id:input})',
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
    return Number(await (await bash("head -n 1", {stdin:p.stdout})).stdout.text())
  `,
  });
  const result = yield* runtime.result(live);
  assert.equal(result.status, "succeeded");
  const childPid = result.value.value;
  assert.ok(typeof childPid === "number" && childPid > 0);
  process.kill(childPid, 0);
  return childPid;
});

const pid = await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
console.log(process.versions.bun ? "bun" : "node");
