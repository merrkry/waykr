import assert from "node:assert/strict";
import { Deferred, Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import type { ExecutionTrace } from "#agent/execution/diagnostics.js";
import { json } from "#agent/execution/result.js";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const events: Array<ExecutionTrace> = [];
  const runtime = yield* testRuntime({
    trace: (event) => events.push(event),
  });
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* runtime.result(yield* runtime.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result.value.value;
  });

  assert.deepEqual(
    yield* run(`
      const worker=await js("return input + 1", {input:41})
      const merged=await bash("printf hello")
      const split=await bash("printf out; printf err >&2; exit 7",{stderr:"separate"})
      const {output}=await merged.result()
      const {stdout,stderr,exitCode}=await split.result()
      return [await worker.result(),await output.text(),await stdout.text(),await stderr.text(),exitCode]
    `),
    [42, "hello", "out", "err", 7],
  );
  // Direct arguments must survive without shell expansion or extra parsing.
  const literal = '$(printf wrong) "two words" $HOME; *';
  assert.deepEqual(
    yield* run(
      `
    const p = await spawn({runtime:"process", executable:"printf", args:["%s",input]})
    const status = await p.result()
    const reader = p.content.reader()
    return [{exitCode:status.exitCode}, (await reader.read()).parts[0].text, (await reader.read()).eof]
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
  // A process result is an exit status. Waiting for it here would prevent
  // the next script from sending the data that lets the process finish.
  const invalid = yield* run(
    `
    const ref = {type:"result", id:input}
    const message = await byteSource(ref).text().catch(e => e.message)
    const copy = await bash("cat", {stdin:ref})
    const outcome = await copy.outcome()
    return [message, outcome.status, outcome.error.message]
  `,
    server,
  ).pipe(Effect.timeout(2000));
  assert.ok(Array.isArray(invalid));
  assert.match(String(invalid[0]), /exit status.*stdout/);
  assert.deepEqual(invalid.slice(1), ["failed", invalid[0]]);
  assert.deepEqual(
    yield* run(
      `
    const p = execution(input)
    await p.stdin.write("continued")
    await p.stdin.close()
    const exit = await p.result()
    const q = await spawn({runtime:"process", executable:"cat", stdin:exit.stdout})
    await q.result()
    return [{exitCode:exit.exitCode}, await q.stdout.text()]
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

  const caller = (yield* runtime.status(copy)).parentId;
  assert.ok(caller);
  assert.partialDeepStrictEqual(
    events.filter((r) => r.type === "read" && r.id === producer),
    [{ source: "result", id: producer, caller, bytes: 3 }],
  );

  // A child can start waiting for its parent's result before it is published.
  const script = yield* runtime.evaluate({
    code: `
      const source = {type:"result", id:(await list()).at(-1).id}
      const error = await byteSource(source).bytes().catch(e => e.message)
      if (!error.includes("cannot wait for its own result")) throw Error(error)
      await spawn({runtime:"process", executable:"cat", stdin:source})
      return new Uint8Array([0,255,42])
    `,
  });
  assert.equal((yield* runtime.result(script).pipe(Effect.timeout(2000))).status, "succeeded");
  const child = (yield* runtime.list()).find((job) => job.id > script);
  assert.equal(child?.kind, "process");
  assert.equal((yield* runtime.result(child.id)).status, "succeeded");
  assert.deepEqual((yield* runtime.observe(child.id)).output?.data, Uint8Array.of(0, 255, 42));
});

await runScenario(scenario);
