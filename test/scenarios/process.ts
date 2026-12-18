import assert from "node:assert/strict";
import { Effect, Stream } from "effect";
import { platform } from "../../src/platform.js";
import { processTools } from "../../src/quickjs/process.js";
import { makeRuntime } from "../../src/runtime.js";
import { bytes, json } from "../../src/execution/result.js";
import { ExecutionExpired, ResultExpired } from "../../src/execution/supervisor.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* makeRuntime();
  const raw = yield* runtime.spawn({ executable: "printf", args: ["%s", "$HOME; echo literal"] });
  assert.deepEqual(yield* runtime.result(raw), {
    status: "succeeded",
    value: json({ exitCode: 0 }),
  });
  const first = yield* runtime.observe(raw, { maxBytes: 5 });
  assert.equal(new TextDecoder().decode(first.output?.data), "$HOME");
  assert.equal(first.output?.eof, false);
  const rest = yield* runtime.observe(raw, { offset: first.output.next });
  assert.equal(new TextDecoder().decode(rest.output?.data), "; echo literal");
  assert.equal(rest.output?.eof, true);
  yield* runtime.release(raw);
  assert.equal((yield* runtime.usage()).historyBytes, 0);

  const tiny = yield* makeRuntime({ limits: { historyBytes: 4, maxRecords: 2, resultBytes: 16 } });
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const image = yield* tiny.evaluate({ code: "return new Uint8Array(input)", input: [...png] });
  assert.deepEqual(yield* tiny.result(image), { status: "succeeded", value: bytes(png) });
  const proc = yield* tiny.spawn({ executable: "printf", args: ["abcdef"] });
  yield* tiny.result(proc);
  assert.equal((yield* tiny.execution(proc)).kind, "process");
  assert.equal((yield* tiny.execution(image)).kind, "quickjs");
  assert.ok((yield* Effect.flip(tiny.result(image))) instanceof ResultExpired);
  const third = yield* tiny.spawn({ executable: "cat" });
  assert.ok((yield* Effect.flip(tiny.execution(image))) instanceof ExecutionExpired);
  yield* tiny.result(third);
  assert.equal((yield* tiny.list()).length, 2);

  const sh = processTools(runtime);
  const run = Effect.fnUntraced(function* (...args: Parameters<typeof sh.start>) {
    return yield* sh.initial(yield* sh.start(...args), 3000);
  });
  const stream = Effect.fnUntraced(function* (id: number) {
    const p = yield* runtime.execution(id);
    assert.equal(p.kind, "process");
    return yield* p.stdout.stream().pipe(Stream.decodeText(), Stream.take(1), Stream.mkString);
  });

  const direct = yield* run("cat; printf err >&2; exit 7", { stdin: "open" });
  assert.equal(direct.status, "succeeded");
  assert.ok("exitCode" in direct && direct.exitCode === 7);
  assert.equal(new TextDecoder().decode((yield* sh.read(direct.stdout)).data), "open");
  assert.equal(new TextDecoder().decode((yield* sh.read(direct.stderr)).data), "err");
  assert.equal((yield* run("cat")).output, "");
  const missing = yield* run("cat", { cwd: "/dev/null/missing" });
  assert.equal(missing.status, "failed");

  const id = yield* sh.start("printf ready; cat", { stdin: { type: "interactive" } });
  const { stdout } = yield* sh.initial(id, 0);
  const ready = yield* stream(id);
  assert.equal(ready, "ready");
  const pending = yield* runtime.observe(id, { waitMs: 5, maxBytes: 2 });
  assert.equal(pending.status, "running");
  assert.equal(new TextDecoder().decode(pending.output?.data), "re");
  assert.equal((yield* runtime.list()).find((item) => item.id === id)?.status, "running");
  assert.match(String(yield* Effect.flip(sh.write(id, "a".repeat(65_537)))), /65536/);
  const frozen = yield* sh.snapshot(stdout);
  assert.equal((yield* run("cat", { stdin: frozen })).output, "ready");
  const follower = yield* sh.start("cat", { stdin: stdout });
  yield* sh.write(id, "!");
  yield* sh.close(id);
  assert.match(String(yield* Effect.flip(sh.write(id, "?"))), /closed/);
  assert.equal((yield* sh.initial(follower, 3000)).output, "ready!");
  assert.equal((yield* run("cat", { stdin: stdout })).output, "ready!");
  assert.equal((yield* run("cat", { stdin: frozen })).output, "ready");

  const tooLarge = yield* Effect.flip(sh.start("cat", { stdin: "x".repeat(1024 * 1024 + 1) }));
  assert.match(String(tooLarge), /Inline stdin exceeds/);
  const cap = 1024 * 1024;
  const full = yield* run(`head -c ${cap} /dev/zero`);
  assert.equal(full.output?.length, cap);
  assert.equal((yield* run("wc -c", { stdin: full.stdout })).output?.trim(), String(cap));
  const long = yield* run(`head -c ${cap + 1} /dev/zero; head -c ${cap + 1} /dev/zero >&2`);
  assert.equal(long.output, undefined);
  assert.ok(long.preview && long.preview.length < cap);
  assert.equal(long.omittedBytes, long.combined.start);
  for (const channel of [long.stdout, long.stderr, long.combined]) {
    assert.ok(channel.byteLength - channel.start <= cap);
    assert.ok(channel.start > 0);
    assert.equal((yield* Effect.flip(sh.read(channel))).name, "OutputExpired");
    assert.match(String(yield* Effect.flip(sh.start("cat", { stdin: channel }))), /expired/);
  }

  const limited = processTools(yield* makeRuntime({ limits: { historyBytes: 32_768 } }));
  const bigId = yield* limited.start("head -c 100000 /dev/zero");
  const big = yield* limited.initial(bigId, 3000);
  assert.ok("stdout" in big && big.stdout.start > 0);
  assert.equal((yield* Effect.flip(limited.read(big.stdout))).name, "OutputExpired");
  assert.match(String(yield* Effect.flip(limited.start("cat", { stdin: big.stdout }))), /expired/);

  const stopped = yield* sh.start("cat", { stdin: { type: "interactive" } });
  yield* sh.cancel(stopped);
  const stoppedResult = yield* sh.initial(stopped, 3000);
  assert.equal(stoppedResult.status, "cancelled");
  assert.equal(stoppedResult.stdout.eof, true);
  assert.match(String(yield* Effect.flip(sh.write(stopped, "late"))), /closed/);

  const active = yield* sh.start("echo $$; exec cat", { stdin: { type: "interactive" } });
  const pid = Number(yield* stream(active));
  yield* sh.cancel(active);
  assert.equal((yield* sh.initial(active, 3000)).status, "cancelled");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.match(String(yield* Effect.flip(sh.write(active, "late"))), /closed/);
  const orphan = yield* sh.start("echo $$; exec cat", { stdin: { type: "interactive" } });
  const orphanPid = Number(yield* stream(orphan));
  yield* runtime.shutdown;
  assert.throws(() => process.kill(orphanPid, 0), { code: "ESRCH" });
  assert.deepEqual(yield* runtime.usage(), {
    records: 0,
    running: 0,
    resultBytes: 0,
    historyBytes: 0,
  });
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
