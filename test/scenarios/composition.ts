import assert from "node:assert/strict";
import { Deferred, Effect, Fiber } from "effect";
import { bytes, json } from "../../src/execution/result.js";
import { CapacityExceeded } from "../../src/execution/supervisor.js";
import { makeRuntime } from "../../src/runtime.js";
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
  const runtime = yield* makeRuntime({ limits: { maxRunning: recursive ? 3 : 2 } });
  const reading = yield* Deferred.make<void>();
  const issues = yield* Deferred.make<Array<number>>();
  let queries = 0;
  const join = yield* runtime.evaluate(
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
  const preview = yield* runtime.observe(join, { waitMs: 5, maxBytes: 3 });
  assert.equal(preview.status, "running");
  assert.equal(new TextDecoder().decode(preview.output?.data), "wai");
  const waiting = yield* Effect.forkChild(runtime.observe(join, { waitMs: 5000 }), {
    startImmediately: true,
  });
  yield* Fiber.interrupt(waiting);
  const requested = yield* Deferred.make<void>();
  const filter = runtime.evaluate(
    recursive
      ? { code: countCode, input: { filter: filterCode, id: join } }
      : { code: filterCode, input: join },
    {
      ci: () => Effect.as(Deferred.succeed(requested, undefined), [7]),
    },
  );
  const early = yield* filter;
  yield* Deferred.await(requested);
  assert.equal((yield* runtime.observe(join)).status, "running");
  assert.ok(
    (yield* Effect.flip(runtime.evaluate({ code: "return 0" }))) instanceof CapacityExceeded,
  );
  yield* Deferred.succeed(issues, [7, 9, 11]);
  const expected = { status: "succeeded", value: json(recursive ? 1 : [9]) };
  assert.deepEqual(yield* runtime.result(early), expected);
  assert.deepEqual(yield* runtime.result(join), { status: "succeeded", value: json([7, 9]) });
  const late = yield* filter;
  assert.deepEqual(yield* runtime.result(late), expected);
  const records = yield* runtime.list();
  assert.equal(records.filter((r) => r.label === joinCode).length, 1);
  assert.equal(records.filter((r) => r.label === filterCode).length, 2);
  assert.equal(queries, 1);
  const rest = yield* runtime.observe(join, { offset: preview.output!.next });
  assert.equal(new TextDecoder().decode(rest.output?.data), "tingdone");
  assert.equal(rest.output?.eof, true);
});

const scenario = Effect.gen(function* () {
  yield* composition(false);
  yield* composition(true);
  const runtime = yield* makeRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: number | null = null) {
    const id = yield* runtime.evaluate({ code, input });
    const result = yield* runtime.result(id);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });
  const failed = yield* runtime.evaluate({ code: 'throw new TypeError("bad")' });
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
    const info=await job.status()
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
  const binary = yield* runtime.evaluate({
    code: 'text("abc");return new Uint8Array([0,1,255,3]).subarray(1,3)',
  });
  assert.deepEqual(yield* runtime.result(binary), {
    status: "succeeded",
    value: bytes(Uint8Array.of(1, 255)),
  });
  assert.deepEqual(
    yield* run(
      `
    const original=execution(input)
    const reader=original.content.reader()
    await reader.read({maxBytes:1})
    const view=await reader.read({maxBytes:1})
    const first=await original.result()
    first[0]=42
    const copy=await original.outcome()
    return [view.parts[0].text,view.eof,copy.value instanceof Uint8Array,...copy.value]
  `,
      binary,
    ),
    ["b", false, true, 1, 255],
  );

  for (const stdout of ['{"ok":true}', "invalid"]) {
    const producer = yield* runtime.spawn({
      executable: "bash",
      args: ["-c", 'printf %s "$1"; exit 7', "bash", stdout],
    });
    const consumer = yield* runtime.evaluate({
      input: producer,
      code: `
        const job = execution(input)
        const {exitCode} = await job.result()
        return [exitCode, await job.stdout.json()]
      `,
    });
    const parsed = yield* runtime.result(consumer);
    if (stdout === "invalid") {
      assert.equal(parsed.status, "failed");
      assert.partialDeepStrictEqual(parsed.error, { type: "json", value: { name: "SyntaxError" } });
    } else {
      assert.deepEqual(parsed, { status: "succeeded", value: json([7, { ok: true }]) });
    }
    assert.deepEqual(yield* runtime.result(producer), {
      status: "succeeded",
      value: json({ exitCode: 7 }),
    });
  }

  const link = yield* runtime.evaluate({ code: `return execution(${binary})` });
  assert.deepEqual(yield* runtime.result(link), {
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
  const parent = yield* runtime.evaluate(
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
  const child = (yield* runtime.list()).find((r) => r.label === "return await hold()");
  assert.ok(child);
  yield* runtime.cancel(parent);
  assert.deepEqual(yield* runtime.result(parent), { status: "cancelled" });
  assert.equal((yield* runtime.observe(child.id)).status, "running");
  yield* Deferred.succeed(gate, 42);
  assert.equal(yield* run("return execution(input).result()", child.id), 42);

  const tiny = yield* makeRuntime({
    limits: {
      resultBytes: 64,
      historyBytes: 3,
    },
  });
  const constrained = yield* tiny.evaluate({ code: 'text("abcdef")' });
  yield* tiny.result(constrained);
  const gap = yield* tiny.evaluate({
    code: `
    const page = await execution(input).content.reader().read()
    return [page.omittedBytes, page.parts[0].text, page.eof]
  `,
    input: constrained,
  });
  assert.deepEqual(yield* tiny.result(gap), {
    status: "succeeded",
    value: json([3, "def", true]),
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
