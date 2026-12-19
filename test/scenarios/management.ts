import assert from "node:assert/strict";
import { Deferred, Effect } from "effect";
import { json } from "../../src/execution/result.js";
import { makeRuntime } from "../../src/runtime.js";
import type { RuntimeEvent } from "../../src/runtime.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const events: Array<RuntimeEvent> = [];
  const pressure = yield* Deferred.make<void>();
  const host = yield* makeRuntime({
    limits: { maxRunning: 2, maxRecords: 2, managementTimeoutMs: 500 },
    publish: (event) => {
      events.push(event);
      if (event.type === "capacityPressure") {
        Deferred.doneUnsafe(pressure, Effect.void);
      }
    },
  });
  const blocker = yield* host.evaluate({ code: "while(true){}" });
  const parent = yield* host.evaluate({
    code: `
    notify("starting")
    const p = await bash("printf 42")
    return p.stdout.text()
  `,
  });
  yield* Deferred.await(pressure);
  assert.deepEqual(events, [
    { type: "notification", id: parent, message: "starting" },
    { type: "capacityPressure", limit: 2, waiting: [parent] },
  ]);
  const stuck = yield* host.manage('text("busy");while(true){}');
  assert.equal((yield* Effect.flip(host.manage("return 1")))._tag, "ManagementBusy");
  const expired = yield* host.result(stuck);
  assert.partialDeepStrictEqual(expired, {
    status: "failed",
    error: { value: { name: "TimeoutError" } },
  });
  assert.deepEqual((yield* host.content(stuck, 0)).parts, [{ type: "text", text: "busy" }]);
  const inspect = yield* host.manage(`return [
    typeof spawn, typeof bash, (await list()).length,
    (await api()).includes("spawn"), (await api("bash")).includes("declare function bash"),
    (await api("Job.cancel")).includes("cancel()")
  ]`);
  assert.deepEqual(yield* host.result(inspect), {
    status: "succeeded",
    value: json(["undefined", "undefined", 3, false, false, true]),
  });
  const cancel = yield* host.manage(`await execution(${blocker}).cancel()`);
  yield* host.result(cancel);
  assert.deepEqual(yield* host.result(parent), { status: "succeeded", value: json("42") });
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
