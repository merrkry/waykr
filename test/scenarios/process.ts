import assert from "node:assert/strict";
import { Effect, Stream } from "effect";
import { platform } from "../../src/platform.js";
import { makeProcesses } from "../../src/process/session.js";

const scenario = Effect.gen(function* () {
  const sh = yield* makeProcesses();
  const wait = Effect.fnUntraced(function* (id: number, ms?: number) {
    const result = yield* sh.wait(id, ms);
    assert.ok("stdout" in result);
    return result;
  });
  const run = Effect.fnUntraced(function* (...args: Parameters<typeof sh.start>) {
    return yield* wait(yield* sh.start(...args), 3000);
  });

  const direct = yield* run("cat; printf err >&2; exit 7", { stdin: "open" });
  assert.equal(direct.status, "succeeded");
  assert.ok("exitCode" in direct && direct.exitCode === 7);
  assert.equal(new TextDecoder().decode(sh.read(direct.stdout).data), "open");
  assert.equal(new TextDecoder().decode(sh.read(direct.stderr).data), "err");
  assert.equal((yield* run("cat")).output, "");
  const missing = yield* run("cat", { cwd: "/dev/null/missing" });
  assert.equal(missing.status, "failed");

  const id = yield* sh.start("printf ready; cat", { stdin: { type: "interactive" } });
  const { stdout } = yield* wait(id);
  const ready = yield* sh.source(stdout).pipe(Stream.decodeText(), Stream.take(1), Stream.mkString);
  assert.equal(ready, "ready");
  const frozen = sh.snapshot(stdout);
  assert.equal((yield* run("cat", { stdin: frozen })).output, "ready");
  const follower = yield* sh.start("cat", { stdin: stdout });
  sh.write(id, "!");
  sh.close(id);
  assert.throws(() => sh.write(id, "?"), /closed/);
  assert.equal((yield* wait(follower, 3000)).output, "ready!");
  assert.equal((yield* run("cat", { stdin: stdout })).output, "ready!");
  assert.equal((yield* run("cat", { stdin: frozen })).output, "ready");

  const long = yield* run("head -c 1200000 /dev/zero");
  assert.equal(long.output, undefined);
  assert.ok(long.preview && long.preview.length < 1200000);
  assert.equal((yield* run("wc -c", { stdin: long.stdout })).output?.trim(), "1200000");

  const limited = yield* makeProcesses(32768);
  const bigId = yield* limited.start("head -c 100000 /dev/zero");
  const big = yield* limited.wait(bigId, 3000);
  assert.ok("stdout" in big && big.stdout.start > 0);
  assert.throws(() => limited.read(big.stdout), /expired/);
  assert.match(String(yield* Effect.flip(limited.start("cat", { stdin: big.stdout }))), /expired/);

  const stopped = yield* sh.start("cat", { stdin: { type: "interactive" } });
  yield* sh.cancel(stopped);
  const stoppedResult = yield* wait(stopped, 3000);
  assert.equal(stoppedResult.status, "cancelled");
  assert.equal(stoppedResult.stdout.eof, true);
  assert.throws(() => sh.write(stopped, "late"), /closed/);

  const active = yield* sh.start("echo $$; exec cat", { stdin: { type: "interactive" } });
  const activeRef = yield* wait(active);
  const pid = Number(
    yield* sh.source(activeRef.stdout).pipe(Stream.decodeText(), Stream.take(1), Stream.mkString),
  );
  yield* sh.cancel(active);
  assert.equal((yield* wait(active, 3000)).status, "cancelled");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.throws(() => sh.write(active, "late"), /closed/);
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
