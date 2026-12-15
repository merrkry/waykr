import assert from "node:assert/strict";
import { Effect } from "effect";
import { makeCodemode } from "../../src/codemode/session.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const { execute } = yield* makeCodemode();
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
    const p = await wait(id, {yieldMs: 100})
    return p.preview
  `),
  );
  assert.ok(pid > 0);
  process.kill(pid, 0);
  return pid;
});

const pid = await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
console.log(process.versions.bun ? "bun" : "node");
