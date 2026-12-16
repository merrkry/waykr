import assert from "node:assert/strict";
import { Effect, FileSystem, Fiber, Scope, Exit } from "effect";
import { makeCodemode } from "../../src/codemode/session.js";
import { makeSession } from "../../src/session.js";
import { platform } from "../../src/platform.js";

const setup = Effect.flatMap(makeSession(), makeCodemode);
const scenario = Effect.gen(function* () {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const closed = yield* Scope.provide(scope)(setup);
  const pending = yield* Effect.forkChild(closed.execute("while (true) {}", { timeoutMs: 1000 }), {
    startImmediately: true,
  });
  yield* Scope.close(scope, Exit.void);
  assert.equal((yield* Fiber.join(pending)).errorKind, "aborted");
  assert.equal((yield* closed.execute("return 1")).errorKind, "aborted");

  const { execute } = yield* setup;
  const run = Effect.fnUntraced(function* (code: string) {
    const result = yield* execute(code, { waitMs: 3000 });
    assert.ok(result.ok, JSON.stringify(result.content));
    return result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
  });

  const lost = yield* execute(`
    const p = await bash("cat", {stdin: {type:"interactive"}, yieldMs: 0})
    if (p.status !== "running" || "output" in p) throw Error("expected pending")
    throw Error("lost ID")
  `);
  assert.equal(lost.ok, false);
  assert.deepEqual(lost.content, [{ type: "text", text: "lost ID" }]);
  assert.equal(
    yield* run(`
    const [{id}] = await list()
    await write(id, "hello")
    await close(id)
    return (await wait(id)).output
  `),
    "hello",
  );

  assert.equal(
    yield* run(`
    const [{id}] = await list()
    const p = await poll(id)
    const q = await bash("cat", {stdin: await snapshot(p.stdout)})
    const r = await bash("cat", {stdin: q.stdout})
    return [p.output, q.output, r.output]
  `),
    '["hello","hello","hello"]',
  );

  assert.equal(
    yield* run(`
    const p = await bash("printf a中b; printf err >&2; exit 9")
    const first = await read(p.stdout, {limit: 2})
    const rest = await read(p.stdout, {offset: first.next})
    const err = await read(p.stderr, {encoding:"base64"})
    return [p.exitCode,first.text,rest.text,rest.eof,err.data]
  `),
    '[9,"a","中b",true,"ZXJy"]',
  );

  const clipped = yield* execute(`
    const p = await bash("printf '%060000d' 0")
    text(p.output.length)
    return p.output
  `);
  assert.ok(clipped.ok);
  assert.deepEqual(clipped.content[0], { type: "text", text: "60000" });
  assert.equal(clipped.omittedChars, 20005);

  const invalid = yield* execute('await bash("false", { yieldMs: -1 })');
  assert.equal(invalid.ok, false);
  assert.equal(yield* run('return (await list()).some(p => p.label === "false")'), "false");

  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const file = dir + "/pixel";
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  yield* fs.writeFile(file, Buffer.from(png, "base64"));
  const images = yield* execute(
    `
    const file = { type: "file", path: ${JSON.stringify(file)} }
    const p = await bash("cat", {stdin:file})
    image(await readImage(p.stdout))
    const photo = await readImage(file.path, {yieldMs:0})
    image(await wait(photo.id))
  `,
    { waitMs: 3000 },
  );
  assert.ok(images.ok, JSON.stringify(images.content));
  assert.deepEqual(
    images.content,
    Array(2).fill({ type: "image", mimeType: "image/png", data: png }),
  );
  assert.equal(
    yield* run(`
    const photo = (await list()).at(-1)
    return (await poll(photo.id)).mimeType
  `),
    "image/png",
  );
  assert.match(yield* run('return (await readImage("package.json")).error'), /Expected PNG/);
  assert.match(yield* run('return (await readImage("/dev/zero")).error'), /exceeds 4 MiB/);

  const spin = yield* execute("while (true) {}", { timeoutMs: 300 });
  assert.equal(spin.errorKind, "timeout");
  const steered = yield* execute(
    `
    const p = await bash("echo $$; exec cat", {stdin: {type:"interactive"}})
    return p.status
  `,
    { steer: AbortSignal.abort(), waitMs: 10000, timeoutMs: 2000 },
  );
  assert.deepEqual(steered.content, [{ type: "text", text: "running" }]);
  const pid = Number(
    yield* run(`
    const {id} = (await list()).at(-1)
    const p = await poll(id)
    return (await bash("head -n 1", {stdin: p.stdout})).output
  `),
  );
  assert.ok(pid > 0);
  process.kill(pid, 0);
  return pid;
});

const pid = await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
console.log(process.versions.bun ? "bun" : "node");
