import assert from "node:assert/strict";
import { Deferred, Effect, Predicate } from "effect";
import { json } from "#agent/execution/result.js";
import { makeResources } from "#agent/resources.js";
import { vmMemoryLimit } from "#agent/quickjs/protocol.js";
import { runScenario, testRuntime } from "./setup.js";

const until = (ready: () => boolean) =>
  Effect.gen(function* () {
    while (!ready()) {
      yield* Effect.sleep("5 millis");
    }
  }).pipe(Effect.timeout("3 seconds"));

await runScenario(
  Effect.gen(function* () {
    const resources = makeResources({
      maxQuickJS: 3,
      maxProcesses: 1,
      activeVmBytes: vmMemoryLimit,
    });
    const clean = resources.usage();
    const a = yield* testRuntime({ resources });
    const b = yield* testRuntime({ resources });
    const reserved = yield* a.evaluate({ code: "while(true){}", useReservedSlot: true });
    assert.equal(resources.usage().reservedSlotInUse, true);
    const busy = yield* Effect.flip(b.evaluate({ code: "return 1", useReservedSlot: true }));
    assert.ok(Predicate.isTagged(busy, "ReservedSlotBusy"));
    yield* a.cancel(reserved);
    yield* a.result(reserved);
    assert.equal(resources.usage().reservedSlotInUse, false);
    const gate = yield* Deferred.make<number>();
    const parked = yield* a.evaluate(
      { code: "return await gate()" },
      { gate: () => Deferred.await(gate) },
    );
    yield* until(() => resources.usage().snapshotBytes > 0);
    assert.equal(resources.usage().activeVmBytes, 0);
    const started = yield* Deferred.make<void>();
    const spin = yield* b.evaluate(
      { code: "mark(); for (;;) {}" },
      {
        mark: () => Effect.as(Deferred.succeed(started, undefined), null),
      },
    );
    yield* Deferred.await(started);
    yield* Deferred.succeed(gate, 42);
    yield* until(() => resources.usage().waitingVMs === 1);
    const queued = yield* a.evaluate({ code: "return 9" });
    yield* until(() => resources.usage().waitingVMs === 2);
    assert.equal(resources.usage().activeVmBytes, vmMemoryLimit);
    assert.ok(resources.usage().snapshotBytes > 0);
    assert.ok(resources.usage().replyBytes > 0);
    const proc = yield* b.spawn({ executable: "cat", stdin: "interactive" });
    assert.ok(
      Predicate.isTagged(yield* Effect.flip(a.spawn({ executable: "true" })), "CapacityExceeded"),
    );
    // The session has room, but a reserved script cannot lend its slot to a child.
    const launch = yield* b.evaluate({ code: 'return bash("true")', useReservedSlot: true });
    assert.partialDeepStrictEqual(yield* b.result(launch), {
      status: "failed",
      error: { value: { name: "CapacityExceeded" } },
    });
    assert.ok(
      Predicate.isTagged(yield* Effect.flip(a.evaluate({ code: "return 0" })), "CapacityExceeded"),
    );
    yield* a.cancel(queued);
    assert.equal((yield* a.result(queued)).status, "cancelled");
    assert.equal(resources.usage().waitingVMs, 1);
    const recovery = yield* b.evaluate({
      code: `await execution(${spin}).cancel();return 5`,
      useReservedSlot: true,
    });
    assert.deepEqual(yield* b.result(recovery), { status: "succeeded", value: json(5) });
    assert.deepEqual(yield* a.result(parked), { status: "succeeded", value: json(42) });
    assert.equal((yield* b.result(spin)).status, "cancelled");
    assert.equal(resources.usage().snapshotBytes, 0);
    assert.equal(resources.usage().replyBytes, 0);
    yield* b.cancel(proc);
    yield* b.shutdown;
    yield* a.shutdown;
    assert.deepEqual(resources.usage(), clean);

    const tiny = makeResources({ snapshotBytes: 1 });
    const c = yield* testRuntime({ resources: tiny });
    const failed = yield* c.evaluate({ code: "await gate()" }, { gate: () => Effect.never });
    assert.partialDeepStrictEqual(yield* c.result(failed), {
      status: "failed",
      error: { value: { message: "Host snapshot budget exceeded" } },
    });
    assert.equal(tiny.usage().activeVmBytes, 0);
    assert.equal(tiny.usage().snapshotBytes, 0);
    assert.equal((yield* c.result(yield* c.evaluate({ code: "return 1" }))).status, "succeeded");
    yield* c.shutdown;

    // Allow just one read at a time. A busy VM can neither drain the window
    // nor copy the same retained result another 63 times.
    const small = makeResources({ replyBytes: 1100 });
    const d = yield* testRuntime({ resources: small });
    const source = yield* d.evaluate({ code: "return new Uint8Array(1024).fill(17)" });
    assert.equal((yield* d.result(source)).status, "succeeded");
    const reader = yield* d.evaluate({
      input: source,
      code: `
    const reads=Array.from({length:64},()=>execution(input).result());
    const all=await Promise.all(reads);
    return all.reduce((n,x)=>n+x[0],0);
  `,
    });
    assert.deepEqual(yield* d.result(reader), { status: "succeeded", value: json(1088) });
    assert.equal(small.usage().replyBytes, 0);
    const pending = yield* d.evaluate({
      input: source,
      code: `
    for(let i=0;i<64;i++)void execution(input).result()
    for(;;){}
  `,
    });
    yield* until(() => small.usage().replyBytes > 0);
    assert.ok(small.usage().replyBytes <= 1100);
    const e = yield* testRuntime({ resources: small });
    const another = yield* e.evaluate({ code: "return 57" });
    assert.equal((yield* e.result(another)).status, "succeeded");
    const waiting = yield* e.evaluate({
      input: another,
      code: "return await execution(input).result()",
    });
    yield* until(() => small.usage().snapshotBytes > 0);
    assert.equal(small.usage().replyBytes, 1088);
    yield* d.cancel(pending);
    assert.equal((yield* d.result(pending)).status, "cancelled");
    assert.deepEqual(yield* e.result(waiting), { status: "succeeded", value: json(57) });
    yield* e.shutdown;
    assert.equal(small.usage().replyBytes, 0);
    const huge = yield* d.evaluate(
      { code: "return await huge()" },
      { huge: () => Effect.succeed("x".repeat(1101)) },
    );
    assert.equal((yield* d.result(huge)).status, "failed");
    yield* d.shutdown;
    assert.deepEqual(small.usage(), clean);
  }),
);
