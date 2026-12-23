import assert from "node:assert/strict";
import { Deferred, Effect, FileSystem, Predicate } from "effect";
import { json } from "#agent/execution/result.js";
import { processTools } from "#agent/quickjs/process.js";
import type { RuntimeEvent } from "#agent/runtime.js";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const events: Array<RuntimeEvent> = [];
  const pressure = yield* Deferred.make<void>();
  const host = yield* testRuntime({
    limits: { maxQuickJS: 2, maxRecords: 2, reservedSlotTimeoutMs: 500 },
    publish: (event) => {
      events.push(event);
      if (event.type === "capacityPressure") {
        Deferred.doneUnsafe(pressure, Effect.void);
      }
    },
  });
  const reserve = (code: string) => host.evaluate({ code, useReservedSlot: true });
  yield* host.evaluate({ code: "while(true){}", label: "blocker" });
  const parent = yield* host.evaluate({
    code: `
    notify("starting")
    const p = await bash("printf 42")
    return p.output.text()
  `,
  });
  yield* Deferred.await(pressure);
  assert.deepEqual(events, [
    { type: "notification", id: parent, message: "starting" },
    { type: "capacityPressure", resource: "maxRecords", limit: 2, waiting: [parent] },
  ]);
  const stuck = yield* reserve('text("busy");while(true){}');
  assert.ok(Predicate.isTagged(yield* Effect.flip(reserve("return 1")), "ReservedSlotBusy"));
  const expired = yield* host.result(stuck);
  assert.partialDeepStrictEqual(expired, {
    status: "failed",
    error: { value: { name: "TimeoutError" } },
  });
  assert.deepEqual((yield* host.content(stuck, 0)).parts, [{ type: "text", text: "busy" }]);
  const inspect = yield* reserve(`return [
    (await list()).length, (await api()).includes("spawn"),
    (await api("bash")).includes("declare function bash"),
    (await api("Job.cancel")).includes("cancel(options")
  ]`);
  assert.deepEqual(yield* host.result(inspect), {
    status: "succeeded",
    value: json([3, true, true, true]),
  });
  const cancel = yield* reserve(`await (await lookup("blocker")).cancel()`);
  yield* host.result(cancel);
  assert.deepEqual(yield* host.result(parent), { status: "succeeded", value: json("42") });

  const runtime = yield* testRuntime({
    limits: { maxQuickJS: 1, maxProcesses: 1, reservedSlotTimeoutMs: 750 },
  });
  const run = (code: string) => runtime.evaluate({ code, useReservedSlot: true });
  const sh = processTools(runtime);
  const bytes = yield* runtime.evaluate({ code: "return new Uint8Array([0,255])" });
  yield* runtime.result(bytes);
  const cat = yield* runtime.spawn({ executable: "cat", stdin: "interactive" });

  // Pending launches leave the queue when the reserved script times out.
  const queued = yield* run(`return Promise.all([
    bash("echo queued"), bash("echo queued again")
  ])`);
  assert.partialDeepStrictEqual(yield* runtime.result(queued), {
    status: "failed",
    error: { value: { name: "TimeoutError" } },
  });

  // Wait for new data with the normal slot still occupied.
  const reader = yield* run(`
    const p = execution(${cat})
    const r = p.stdout.textReader()
    const poll = await r.read({waitMs:0})
    const next = r.read()
    text("waiting")
    const chunk = await next
    const snapshot = await p.stdout.bytesSnapshot()
    await p.stdin.write("6")
    await p.stdin.close()
    return [poll, chunk, [...await snapshot.bytes()], await p.stdout.json(),
      await p.stderr.text(), [...await byteSource({type:"result", id:${bytes}}).bytes()]]
  `);
  assert.deepEqual((yield* runtime.content(reader, 0)).parts, [{ type: "text", text: "waiting" }]);
  yield* sh.write(cat, "5");
  assert.deepEqual(yield* runtime.result(reader), {
    status: "succeeded",
    value: json([{ status: "pending" }, { status: "data", data: "5" }, [53], 56, "", [0, 255]]),
  });
  yield* runtime.result(cat);
  assert.deepEqual(
    (yield* runtime.list()).map((job) => job.id),
    [bytes, cat, queued, reader],
  );

  // A freed slot admits a child. It outlives the timed-out script that started it.
  const old = yield* runtime.spawn({ executable: "cat", stdin: "interactive" });
  const replace = yield* run(`
    await execution(${old}).cancel()
    const p = await bash("cat", {stdin:{type:"interactive"}})
    text(String(p.id))
    return p.output.text()
  `);
  assert.partialDeepStrictEqual(yield* runtime.result(replace), {
    status: "failed",
    error: { value: { name: "TimeoutError" } },
  });
  const replacement = (yield* runtime.list()).find((job) => job.status === "running");
  assert.equal(replacement?.kind, "process");
  assert.equal(replacement.parentId, replace);
  assert.deepEqual((yield* runtime.content(replace, 0)).parts, [
    { type: "text", text: String(replacement.id) },
  ]);
  yield* sh.close(replacement.id);
  yield* runtime.result(replacement.id);

  const fs = yield* FileSystem.FileSystem;
  const path = (yield* fs.makeTempDirectoryScoped()) + "/value";
  const patch = `*** Begin Patch\n*** Add File: ${path}\n+42\n*** End Patch`;
  const child = yield* run(`
    await apply_patch(${JSON.stringify(patch)})
    const job = await spawn({runtime:"quickjs", code:"return file(input).json()", input:${JSON.stringify(path)}})
    return job.result()
  `);
  assert.deepEqual(yield* runtime.result(child), { status: "succeeded", value: json(42) });
});

await runScenario(scenario);
