import assert from "node:assert/strict";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { makeLocalEnvironment } from "#agent/environment.js";
import { processTools } from "#agent/quickjs/process.js";
import { bytes, json } from "#agent/execution/result.js";
import { ExecutionExpired, ResultExpired } from "#agent/execution/supervisor.js";
import { runScenario, testRuntime } from "./setup.js";

const output = (id: number, stream: "stdout" | "stderr" | "output" = "output") => ({
  type: "output" as const,
  id,
  stream,
});

const scenario = Effect.gen(function* () {
  const runtime = yield* testRuntime();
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

  const tiny = yield* testRuntime({ limits: { historyBytes: 4, maxRecords: 2, resultBytes: 16 } });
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
    const id = yield* sh.start(...args);
    yield* runtime.result(id);
    return id;
  });
  const mergedText = Effect.fnUntraced(function* (id: number) {
    return yield* (yield* runtime.source(output(id))).pipe(Stream.decodeText(), Stream.mkString);
  });
  const stream = Effect.fnUntraced(function* (id: number) {
    const p = yield* runtime.execution(id);
    assert.equal(p.kind, "process");
    return yield* p.output.stream().pipe(Stream.decodeText(), Stream.take(1), Stream.mkString);
  });

  // Each writer makes one write per record at or below PIPE_BUF.
  const writers = yield* run(`test -z "$!" || exit 1
wait
python3 -c '
import os, stat
out, err = os.fstat(1), os.fstat(2)
assert stat.S_ISFIFO(out.st_mode) and os.path.samestat(out, err)
assert os.fpathconf(1, "PC_PIPE_BUF") >= 512
pid = os.fork()
for i in range(128):
    assert os.write(1 if pid else 2, (b"A" if pid else b"B") * 512) == 512
if pid:
    assert os.waitpid(pid, 0)[1] == 0
'`);
  assert.deepEqual(yield* runtime.result(writers), {
    status: "succeeded",
    value: json({ exitCode: 0 }),
  });
  const records = (yield* mergedText(writers)).match(/.{512}/g) ?? [];
  for (const byte of ["A", "B"]) {
    assert.equal(records.filter((record) => record === byte.repeat(512)).length, 128);
  }
  assert.equal(
    yield* mergedText(yield* run("for i in {1..32}; do printf A; printf B >&2; done")),
    "AB".repeat(32),
  );
  assert.deepEqual(yield* runtime.result(yield* run("kill -TERM $$")), {
    status: "succeeded",
    value: json({ signal: "SIGTERM" }),
  });

  // A nonzero exit triggers process group cleanup while the pipe may still contain data.
  const failed = yield* run("head -c 131072 /dev/zero; printf tail >&2; exit 7");
  assert.deepEqual(yield* runtime.result(failed), {
    status: "succeeded",
    value: json({ exitCode: 7 }),
  });
  assert.equal(yield* mergedText(failed), "\0".repeat(131_072) + "tail");
  assert.match(String(yield* Effect.flip(sh.read(output(failed, "stdout")))), /merged/);

  const direct = yield* run("cat; printf err >&2; exit 7", { stdin: "open", stderr: "separate" });
  assert.deepEqual(yield* runtime.result(direct), {
    status: "succeeded",
    value: json({ exitCode: 7 }),
  });
  assert.match(String(yield* Effect.flip(sh.read(output(direct)))), /stdout or stderr/);
  assert.equal(new TextDecoder().decode((yield* sh.read(output(direct, "stdout"))).data), "open");
  assert.equal(new TextDecoder().decode((yield* sh.read(output(direct, "stderr"))).data), "err");
  assert.equal(yield* mergedText(yield* run("cat")), "");
  const missing = yield* run("cat", { cwd: "/dev/null/missing" });
  assert.equal((yield* runtime.result(missing)).status, "failed");

  const id = yield* sh.start("printf ready; cat", { stdin: { type: "interactive" } });
  const stdout = output(id);
  const ready = yield* stream(id);
  assert.equal(ready, "ready");
  const pending = yield* runtime.observe(id, { waitMs: 5, maxBytes: 2 });
  assert.equal(pending.status, "running");
  assert.equal(new TextDecoder().decode(pending.output?.data), "re");
  assert.equal((yield* runtime.list()).find((item) => item.id === id)?.status, "running");
  assert.match(String(yield* Effect.flip(sh.write(id, "a".repeat(65_537)))), /65536/);
  const frozen = yield* sh.snapshot(stdout);
  assert.equal(yield* mergedText(yield* run("cat", { stdin: frozen })), "ready");
  const follower = yield* sh.start("cat", { stdin: stdout });
  yield* sh.write(id, "!");
  yield* sh.close(id);
  assert.match(String(yield* Effect.flip(sh.write(id, "?"))), /closed/);
  assert.equal(yield* mergedText(follower), "ready!");
  assert.equal(yield* mergedText(yield* run("cat", { stdin: stdout })), "ready!");
  assert.equal(yield* mergedText(yield* run("cat", { stdin: frozen })), "ready");

  const tooLarge = yield* Effect.flip(sh.start("cat", { stdin: "x".repeat(1024 * 1024 + 1) }));
  assert.match(String(tooLarge), /Inline stdin exceeds/);
  const cap = 1024 * 1024;
  const full = yield* run(`head -c ${cap} /dev/zero`);
  assert.equal((yield* mergedText(full)).length, cap);
  assert.equal(
    (yield* mergedText(yield* run("wc -c", { stdin: output(full) }))).trim(),
    String(cap),
  );
  const long = yield* run(`head -c ${cap + 1} /dev/zero; head -c ${cap + 1} /dev/zero >&2`);
  const page = yield* runtime.content(long, 0, { maxBytes: 4096 });
  assert.ok(typeof page.next === "number");
  assert.equal(page.next - page.omittedBytes, 4096);
  assert.equal(page.omittedBytes, (yield* runtime.output(output(long))).start);
  const split = yield* run(`head -c ${cap + 1} /dev/zero; head -c ${cap + 1} /dev/zero >&2`, {
    stderr: "separate",
  });
  for (const channel of [output(long), output(split, "stdout"), output(split, "stderr")]) {
    const { until, start } = yield* runtime.output(channel);
    assert.ok(until - start <= cap);
    assert.ok(start > 0);
    assert.equal((yield* Effect.flip(sh.read(channel))).name, "OutputExpired");
    assert.match(String(yield* Effect.flip(sh.start("cat", { stdin: channel }))), /expired/);
  }

  const small = yield* testRuntime({ limits: { historyBytes: 32_768 } });
  const limited = processTools(small);
  const bigId = yield* limited.start("head -c 100000 /dev/zero");
  yield* small.result(bigId);
  assert.ok((yield* small.output(output(bigId))).start > 0);
  assert.equal((yield* Effect.flip(limited.read(output(bigId)))).name, "OutputExpired");
  assert.match(
    String(yield* Effect.flip(limited.start("cat", { stdin: output(bigId) }))),
    /expired/,
  );

  // Hold the consumer before it can drain stdin, independent of OS pipe capacity.
  const environment = yield* makeLocalEnvironment();
  const lines = Array.from({ length: 64 }, (_, n) => n + "\n");
  const paused = Effect.fnUntraced(function* () {
    const resume = yield* Deferred.make<void>();
    const prepare = yield* environment.prepareProcess({
      executable: "cat",
      stdin: "interactive",
      merged: true,
    });
    const id = yield* runtime.start("cat", (open, child) => {
      const task = prepare(open, child);
      return { ...task, run: Effect.andThen(Deferred.await(resume), task.run) };
    });
    const writing = yield* Effect.forkChild(
      Effect.forEach(lines, (line) => sh.write(id, line), { discard: true }),
      { startImmediately: true },
    );
    assert.equal(writing.pollUnsafe(), undefined);
    return { id, writing, resume };
  });
  const slow = yield* paused();
  yield* Deferred.succeed(slow.resume, undefined);
  yield* Fiber.join(slow.writing);
  yield* sh.close(slow.id);
  assert.equal(yield* mergedText(slow.id), lines.join(""));

  // The final write is already blocked when another script tries to write
  // and a third closes the pipe. Nothing can slip in between it and EOF.
  const ending = yield* paused();
  const finish = yield* Effect.forkChild(sh.write(ending.id, "end", true), {
    startImmediately: true,
  });
  const late = yield* Effect.forkChild(sh.write(ending.id, "late"), { startImmediately: true });
  const closing = yield* Effect.forkChild(sh.close(ending.id), { startImmediately: true });
  assert.equal(finish.pollUnsafe(), undefined);
  yield* Deferred.succeed(ending.resume, undefined);
  yield* Fiber.join(finish);
  yield* Fiber.join(closing);
  assert.match(String(yield* Effect.flip(Fiber.join(late))), /closed/);
  assert.match(yield* mergedText(ending.id), /^(?:[0-9]+\n)+end$/);

  const stopped = yield* paused();
  yield* runtime.cancel(stopped.id);
  assert.equal((yield* runtime.result(stopped.id)).status, "cancelled");
  assert.match(String(yield* Effect.flip(Fiber.join(stopped.writing))), /stdin is closed$/);
  assert.equal((yield* sh.read(output(stopped.id))).eof, true);
  assert.match(String(yield* Effect.flip(sh.write(stopped.id, "late"))), /closed/);

  // A process can stop reading before it exits.
  const closed = yield* sh.start("exec 0<&-; printf closed; exec sleep 30", {
    stdin: { type: "interactive" },
    stderr: "separate",
  });
  assert.equal(yield* stream(closed), "closed");
  const send = Effect.forever(sh.write(closed, "x".repeat(65_536)));
  assert.match(String(yield* Effect.flip(send).pipe(Effect.timeout(3000))), /stdin is closed$/);
  assert.equal((yield* runtime.status(closed)).status, "running");
  yield* runtime.cancel(closed);

  const active = yield* sh.start("echo $$; exec cat", { stdin: { type: "interactive" } });
  const pid = Number(yield* stream(active));
  yield* runtime.cancel(active);
  assert.equal((yield* runtime.result(active)).status, "cancelled");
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

await runScenario(scenario);
