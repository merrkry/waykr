import assert from "node:assert/strict";
import { Deferred, Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { json } from "../../src/execution/result.js";
import { platform } from "../../src/platform.js";
import { makeSession } from "../../src/session.js";

const scenario = Effect.gen(function* () {
  const session = yield* makeSession();
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* session.result(yield* session.evaluate({ code, input }));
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
    return [status, (await p.next()).chunk, (await p.next()).chunk]
  `,
      literal,
    ),
    [{ exitCode: 0 }, literal, ""],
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
    return [exit, (await q.next()).chunk]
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

  const release = yield* Deferred.make<void>();
  const producer = yield* session.evaluate(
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
  assert.equal((yield* session.observe(copy)).status, "running");
  yield* Deferred.succeed(release, undefined);
  assert.deepEqual(yield* session.result(copy), {
    status: "succeeded",
    value: json({ exitCode: 0 }),
  });
  assert.deepEqual((yield* session.observe(copy)).output?.data, Uint8Array.of(0, 255, 42));
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
