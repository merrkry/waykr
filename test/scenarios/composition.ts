import assert from "node:assert/strict";
import { Deferred, Effect, Fiber } from "effect";
import { bytes, json } from "../../src/execution/result.js";
import { CapacityExceeded } from "../../src/execution/supervisor.js";
import { makeSession } from "../../src/session.js";
import { platform } from "../../src/platform.js";

const joinCode = `
  const commits = input.commits
  text("waiting")
  const rows = await issues()
  text("done")
  return rows.filter(x => commits.includes(x))
`;
const filterCode = `
  const [ids, fixed] = await Promise.all([execution(input).result(), ci()])
  return ids.filter(id => !fixed.includes(id))
`;
const countCode = `
  const child = await spawn({runtime:"quickjs",code:input.filter,input:input.id})
  return (await child.result()).length
`;

const composition = Effect.fnUntraced(function* (recursive: boolean) {
  const session = yield* makeSession({ maxRunning: recursive ? 3 : 2 });
  const reading = yield* Deferred.make<void>();
  const issues = yield* Deferred.make<number[]>();
  let queries = 0;
  const join = yield* session.evaluate(
    { code: joinCode, input: { commits: [7, 9] } },
    {
      issues: () =>
        Effect.gen(function* () {
          queries++;
          yield* Deferred.succeed(reading, undefined);
          return yield* Deferred.await(issues);
        }),
    },
  );
  yield* Deferred.await(reading);
  const preview = yield* session.observe(join, { waitMs: 5, maxBytes: 3 });
  assert.equal(preview.status, "running");
  assert.equal(new TextDecoder().decode(preview.output?.data), "wai");
  const waiting = yield* Effect.forkChild(session.observe(join, { waitMs: 5000 }), {
    startImmediately: true,
  });
  yield* Fiber.interrupt(waiting);
  const requested = yield* Deferred.make<void>();
  const filter = session.evaluate(
    recursive
      ? { code: countCode, input: { filter: filterCode, id: join } }
      : { code: filterCode, input: join },
    {
      ci: () => Effect.as(Deferred.succeed(requested, undefined), [7]),
    },
  );
  const early = yield* filter;
  yield* Deferred.await(requested);
  assert.equal((yield* session.observe(join)).status, "running");
  assert.ok(
    (yield* Effect.flip(session.evaluate({ code: "return 0" }))) instanceof CapacityExceeded,
  );
  yield* Deferred.succeed(issues, [7, 9, 11]);
  const expected = { status: "succeeded", value: json(recursive ? 1 : [9]) };
  assert.deepEqual(yield* session.result(early), expected);
  assert.deepEqual(yield* session.result(join), { status: "succeeded", value: json([7, 9]) });
  const late = yield* filter;
  assert.deepEqual(yield* session.result(late), expected);
  const records = yield* session.list();
  assert.equal(records.filter((r) => r.label === joinCode).length, 1);
  assert.equal(records.filter((r) => r.label === filterCode).length, 2);
  assert.equal(queries, 1);
  const rest = yield* session.observe(join, { offset: preview.output!.next });
  assert.equal(new TextDecoder().decode(rest.output?.data), "tingdone");
  assert.equal(rest.output?.eof, true);
});

const scenario = Effect.gen(function* () {
  yield* composition(false);
  yield* composition(true);
  const session = yield* makeSession();
  const run = Effect.fnUntraced(function* (code: string, input: number | null = null) {
    const id = yield* session.evaluate({ code, input });
    const result = yield* session.result(id);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });
  const failed = yield* session.evaluate({ code: 'throw new TypeError("bad")' });
  assert.deepEqual(
    yield* run(
      `
    const job=execution(input)
    const [a,b]=await Promise.allSettled([job.result(),job.outcome()])
    return [a.reason.name, a.reason.id, a.reason.cause, b.value]
  `,
      failed,
    ),
    [
      "ExecutionFailed",
      failed,
      { name: "TypeError", message: "bad" },
      { status: "failed", error: { name: "TypeError", message: "bad" } },
    ],
  );

  assert.deepEqual(
    yield* run(`
    const job=await spawn({runtime:"quickjs",code:"while(true){}"})
    const info=await job.observe()
    const listed=(await list()).some(x=>x.id===job.id)
    await job.cancel()
    const outcome=await job.outcome()
    const cancelled=await job.result().catch(e=>e.name)
    await job.release()
    const expired=await job.result().catch(e=>e.name)
    const unknown=await execution(99999).outcome().catch(e=>e.name)
    return [info.status,listed,outcome,cancelled,expired,unknown]
  `),
    [
      "running",
      true,
      { status: "cancelled" },
      "ExecutionCancelled",
      "ExecutionExpired",
      "UnknownExecution",
    ],
  );

  assert.deepEqual(
    yield* run(`
      const empty = await spawn({runtime: "quickjs", code: "return new Uint8Array()"})
      return empty.result()
    `),
    new Uint8Array(),
  );
  const binary = yield* session.evaluate({
    code: 'text("abc");return new Uint8Array([0,1,255,3]).subarray(1,3)',
  });
  assert.deepEqual(yield* session.result(binary), {
    status: "succeeded",
    value: bytes(Uint8Array.of(1, 255)),
  });
  assert.deepEqual(
    yield* run(
      `
    const original=execution(input)
    const view=await original.observe({offset:1,maxBytes:1})
    const first=await original.result()
    first[0]=42
    const copy=await original.outcome()
    return [Array.from(view.output.data),view.output.next,copy.value instanceof Uint8Array,...copy.value]
  `,
      binary,
    ),
    [[98], 2, true, 1, 255],
  );

  for (const stdout of ['{"ok":true}', "invalid"]) {
    const producer = yield* session.spawn({
      executable: "bash",
      args: ["-c", 'printf %s "$1"; exit 7', "bash", stdout],
    });
    const consumer = yield* session.evaluate({
      input: producer,
      code: `
        const job = execution(input)
        const {exitCode} = await job.result()
        return [exitCode, await job.stdout.json()]
      `,
    });
    const parsed = yield* session.result(consumer);
    if (stdout === "invalid") {
      assert.equal(parsed.status, "failed");
      assert.partialDeepStrictEqual(parsed.error, { type: "json", value: { name: "SyntaxError" } });
    } else {
      assert.deepEqual(parsed, { status: "succeeded", value: json([7, { ok: true }]) });
    }
    assert.deepEqual(yield* session.result(producer), {
      status: "succeeded",
      value: json({ exitCode: 7 }),
    });
  }

  const link = yield* session.evaluate({ code: `return execution(${binary})` });
  assert.deepEqual(yield* session.result(link), {
    status: "succeeded",
    value: { type: "execution", value: binary },
  });
  assert.deepEqual(
    yield* run(
      `
    const child = await execution(input).result()
    return [child.id, Array.from(await child.result())]
  `,
      link,
    ),
    [binary, [1, 255]],
  );
  const plain = { type: "execution", value: binary };
  assert.deepEqual(yield* run("return " + JSON.stringify(plain)), plain);

  const gate = yield* Deferred.make<number>();
  const ready = yield* Deferred.make<void>();
  const parent = yield* session.evaluate(
    {
      code: `
    const child=await spawn({runtime:"quickjs",code:"return await hold()"})
    return await child.result()
  `,
    },
    {
      hold: () => Effect.andThen(Deferred.succeed(ready, undefined), Deferred.await(gate)),
    },
  );
  yield* Deferred.await(ready);
  const child = (yield* session.list()).find((r) => r.label === "return await hold()");
  assert.ok(child);
  yield* session.cancel(parent);
  assert.deepEqual(yield* session.result(parent), { status: "cancelled" });
  assert.equal((yield* session.observe(child.id)).status, "running");
  yield* Deferred.succeed(gate, 42);
  assert.equal(yield* run("return execution(input).result()", child.id), 42);

  const tiny = yield* makeSession({
    resultBytes: 64,
    historyBytes: 3,
    maxRunning: 1,
    maxQueued: 1,
  });
  const constrained = yield* tiny.evaluate({
    code: `
    text("abcdef")
    const child = {runtime:"quickjs",code:"return 1"}
    return Promise.race([spawn(child),spawn(child)]).catch(e=>e.name)
  `,
  });
  assert.deepEqual(yield* tiny.result(constrained), {
    status: "succeeded",
    value: json("CapacityExceeded"),
  });
  const gap = yield* tiny.evaluate({
    code: `
    return execution(input).observe({offset:0}).catch(e=>[e.name,e.id,e.offset,e.start])
  `,
    input: constrained,
  });
  assert.deepEqual(yield* tiny.result(gap), {
    status: "succeeded",
    value: json(["OutputExpired", constrained, 0, 3]),
  });
  const old = yield* tiny.evaluate({ code: 'return "x".repeat(62)' });
  yield* tiny.result(old);
  yield* tiny.result(yield* tiny.evaluate({ code: "return 0" }));
  const expired = yield* tiny.evaluate({
    code: `
    const old=execution(input)
    return Promise.all([old.result(),old.outcome()].map(p=>p.catch(e=>e.name)))
  `,
    input: old,
  });
  assert.deepEqual(yield* tiny.result(expired), {
    status: "succeeded",
    value: json(["ResultExpired", "ResultExpired"]),
  });
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
