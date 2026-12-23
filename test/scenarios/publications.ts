import assert from "node:assert/strict";
import { Deferred, Effect } from "effect";
import type { Schema } from "effect";
import { makeObserver } from "#agent/harness/observe.js";
import { newBatch } from "#agent/harness/presentation.js";
import { json } from "#agent/execution/result.js";
import { runScenario, testRuntime } from "./setup.js";

await runScenario(
  Effect.gen(function* () {
    const events: Array<unknown> = [];
    const runtime = yield* testRuntime({ publish: (event) => events.push(event) });
    const ready = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const id = yield* runtime.evaluate(
      {
        code: `
      const rows = { body:"x".repeat(90000), owner:"owner-at-end" }
      const saved = publish(rows, "matches")
      rows.owner = "changed"
      await saved
      await ready()
      await gate()
      throw Error("artifact processing failed")
    `,
      },
      {
        ready: () => Deferred.succeed(ready, undefined),
        gate: () => Effect.as(Deferred.await(gate), null),
      },
    );
    yield* Deferred.await(ready).pipe(Effect.timeout(3000));
    assert.deepEqual(events, []);
    assert.equal((yield* runtime.usage()).running, 1);
    const observe = makeObserver(runtime, true);
    const view = yield* observe(id, 0, newBatch(128_000, 20_000));
    assert.equal(view.content.length, 1);
    const block = view.content[0];
    assert.ok(block?.type === "text");
    assert.doesNotMatch(block.text, /owner-at-end|xxxx/);
    const ref = {
      type: "publication",
      id,
      publication: 1,
      label: "matches",
      format: "json",
      byteLength: Buffer.byteLength(
        JSON.stringify({ body: "x".repeat(90_000), owner: "owner-at-end" }),
      ),
    };
    assert.partialDeepStrictEqual(JSON.parse(block.text), {
      status: "running",
      publications: [ref],
    });
    const read = yield* runtime.evaluate({
      code: `
    const saved=await execution(input).publication("matches")
    const first=await saved.value()
    first.owner="edited"
    return (await saved.value()).owner
  `,
      input: id,
    });
    const other = yield* runtime.evaluate({
      code: `
    const job=execution(input.id)
    const [saved]=await job.publications()
    return [(await byteSource(input).json()).owner,(await saved.json()).body.length]
  `,
      input: ref,
    });
    assert.deepEqual(yield* runtime.result(read), {
      status: "succeeded",
      value: json("owner-at-end"),
    });
    assert.deepEqual(yield* runtime.result(other), {
      status: "succeeded",
      value: json(["owner-at-end", 90_000]),
    });
    yield* Deferred.succeed(gate, undefined);
    assert.partialDeepStrictEqual(yield* runtime.result(id), {
      status: "failed",
      error: { value: { message: "artifact processing failed" } },
    });
    const check = Effect.fnUntraced(function* (
      code: string,
      input: Schema.Json,
      expected: Schema.Json,
    ) {
      const script = yield* runtime.evaluate({ code, input });
      assert.deepEqual(yield* runtime.result(script), {
        status: "succeeded",
        value: json(expected),
      });
    });
    const access = "return byteSource(input).value().then(v=>v.owner,e=>e.name)";
    yield* check(access, ref, "owner-at-end");
    yield* runtime.release(id);
    yield* check(access, ref, "ExecutionExpired");

    const binary = yield* runtime.evaluate({
      code: `
    const bytes=new Uint8Array(2**20+7).fill(17)
    const ref=await publish(bytes.subarray(2,-1),"matches")
    bytes.fill(0)
    return ref
  `,
    });
    yield* runtime.result(binary);
    yield* check(
      `
    const ref=await execution(input).result()
    const reader=ref.byteReader()
    const first=await reader.read({maxBytes:3})
    const copy=await ref.value()
    copy.fill(1)
    const p=await bash("wc -c",{stdin:ref})
    return [ref.format,ref.byteLength,Array.from(first.data),(await ref.value())[0],Number(await p.output.text())]
  `,
      binary,
      ["bytes", 1_048_580, [17, 17, 17], 17, 1_048_580],
    );
    yield* check(
      `
    const ref=await publish({body:"x".repeat(1048576),end:"文"})
    return [(await ref.value()).end,await ref.json().catch(e=>e.message.includes("1 MiB"))]
  `,
      null,
      ["文", true],
    );
    yield* check(
      `
      const first=await publish(0)
      for (let i=1; i<130; i++) await publish(i)
      const owner=execution(first.id)
      const page=await owner.publications()
      const rest=await owner.publications(page.at(-1).publication)
      return [page.length, await Promise.all(rest.map(ref=>ref.value()))]
      `,
      null,
      [128, [128, 129]],
    );
    const limited = yield* testRuntime({
      limits: { maxQuickJS: 1, historyBytes: 1024, maxResultBytes: 512 },
    });
    const paused = yield* Deferred.make<Array<Schema.Json>>();
    const owner = yield* limited.evaluate(
      {
        code: `
    const old=await publish([1],"items")
    const duplicate=await publish([2],"items").then(()=>false,e=>e.message.includes("already in use"))
    const large=await publish("x".repeat(512)).catch(e=>e.name)
    const original=await old.json()
    await publish([3])
    const replacement=await publish([4],"items")
    await pause(duplicate, large, original, await old.value().catch(e=>e.name), old.publication !== replacement.publication)
  `,
      },
      { pause: (args) => Effect.andThen(Deferred.succeed(paused, args), Effect.never) },
    );
    assert.deepEqual(yield* Deferred.await(paused).pipe(Effect.timeout(3000)), [
      true,
      "ResultTooLarge",
      [1],
      "PublicationExpired",
      true,
    ]);
    // Even with no free normal slots, publishing and discovery need no child job.
    const inspect = yield* limited.evaluate({
      useReservedSlot: true,
      input: owner,
      code: `
    const job=execution(input)
    const items=await job.publications()
    return [items.length,await (await job.publication("items")).json()]
  `,
    });
    assert.deepEqual(yield* limited.result(inspect), {
      status: "succeeded",
      value: json([1, [4]]),
    });
    yield* limited.cancel(owner);
    assert.equal((yield* limited.result(owner)).status, "cancelled");
    assert.equal((yield* limited.publications(owner, 0)).length, 1);
    yield* limited.release(owner);
    assert.equal((yield* limited.usage()).historyBytes, 0);
  }),
);
