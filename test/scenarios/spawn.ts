import assert from "node:assert/strict";
import { Deferred, Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { json } from "#agent/execution/result.js";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* testRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* runtime.result(yield* runtime.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });

  // Direct arguments must survive without shell expansion or extra parsing.
  const literal = '$(printf wrong) "two words" $HOME; *';
  assert.deepEqual(
    yield* run(
      `
    const p = await spawn({runtime:"process", executable:"printf", args:["%s",input]})
    const status = await p.result()
    const reader = p.content.reader()
    return [status, (await reader.read()).parts[0].text, (await reader.read()).eof]
  `,
      literal,
    ),
    [{ exitCode: 0 }, literal, true],
  );

  const server = yield* run(`
    const p = await spawn({runtime:"process", executable:"cat", stdin:{type:"interactive"}})
    return p.id
  `);
  assert.ok(typeof server === "number");
  assert.deepEqual(
    yield* run(
      `
    const p = execution(input)
    await write(p.id, "continued")
    await close(p.id)
    const exit = await p.result()
    const q = await spawn({runtime:"process", executable:"cat", stdin:p.stdout})
    await q.result()
    return [exit, await q.stdout.text()]
  `,
      server,
    ),
    [{ exitCode: 0 }, "continued"],
  );

  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  assert.equal(
    yield* run(
      `
    const p = await spawn({runtime:"process", executable:input+"/missing"})
    return (await p.outcome()).status
  `,
      dir,
    ),
    "failed",
  );
  assert.deepEqual(
    yield* run(`
    const before = (await list()).length
    const name = await spawn({runtime:"process", executable:"cat", args:"bad"}).catch(e => e.name)
    return [name, (await list()).length - before]
  `),
    ["SchemaError", 0],
  );

  // Resolving a source can fail after the process has started.
  assert.deepEqual(
    yield* run(
      `
      const p = await spawn({runtime:"process", executable:"cat", stdin:file(input)})
      const {status, error} = await p.outcome()
      return [status, error.name, error.message.includes(input)]
    `,
      dir + "/absent",
    ),
    ["failed", "PlatformError", true],
  );

  const release = yield* Deferred.make<void>();
  const producer = yield* runtime.evaluate(
    { code: "await hold(); return new Uint8Array([0,255,42])" },
    { hold: () => Effect.as(Deferred.await(release), null) },
  );
  const copy = yield* run(
    `
    const p = await spawn({runtime:"process", executable:"cat", stdin:{type:"result", id:input}})
    return p.id
  `,
    producer,
  );
  assert.ok(typeof copy === "number");
  assert.equal((yield* runtime.observe(copy)).status, "running");
  yield* Deferred.succeed(release, undefined);
  assert.deepEqual(yield* runtime.result(copy), {
    status: "succeeded",
    value: json({ exitCode: 0 }),
  });
  assert.deepEqual((yield* runtime.observe(copy)).output?.data, Uint8Array.of(0, 255, 42));
});

await runScenario(scenario);
