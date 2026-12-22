import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { makeObserver } from "#agent/harness/observe.js";
import { executionControls } from "#agent/harness/executions.js";
import { modelOutput, newBatch, textBudget } from "#agent/harness/presentation.js";
import { runScenario, testRuntime } from "./setup.js";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const image = [...Buffer.from(png, "base64")];
type Content = ToolResultMessage["content"];
const pictures = (result: Content) => result.filter((p) => p.type === "image");
const text = (result: Content) =>
  result.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
const batch = () => newBatch(128_000, 20_000);
const deadline = () => performance.now() + 3000;

const scenario = Effect.gen(function* () {
  const host = yield* testRuntime();
  const observe = makeObserver(host, true);
  // Pass the exact descriptor shown to the model into a later script.
  const raw = yield* host.evaluate({ code: "return new Uint8Array(input)", input: image });
  const descriptor = text((yield* observe(raw, deadline(), batch())).content)
    .split("\n")
    .at(-1)!;
  assert.deepEqual(JSON.parse(descriptor), {
    id: raw,
    result: { type: "result", id: raw, byteLength: image.length },
  });
  const reuse = yield* host.evaluate({
    input: descriptor,
    code: `
    const ref = JSON.parse(input).result
    const source = byteSource(ref)
    const header = await source.reader().readExactly(4)
    const copy = await bash("cat", {stdin:source})
    return {header:Array.from(header), size:(await copy.output.bytes()).length, photo:image(ref)}
  `,
  });
  const reused = (yield* observe(reuse, deadline(), batch())).content;
  assert.partialDeepStrictEqual(JSON.parse(text(reused).split("\n")[1]!), {
    result: { value: { header: image.slice(0, 4), size: image.length } },
  });
  assert.deepEqual(pictures(reused), [{ type: "image", mimeType: "image/png", data: png }]);

  const fs = yield* FileSystem.FileSystem;
  const path = yield* fs.makeTempFileScoped();
  yield* fs.writeFile(path, Buffer.from(gif, "base64"));
  const id = yield* host.evaluate({
    code: `
    const picture=image(new Uint8Array(input.data))
    const fake={type:"image",source:{type:"file",path:input.file},image:99}
    return {title:"report",photos:[picture,image(file(input.file))], fake, more:picture,
      tail:("\\u0000🍎\\"").repeat(12000),blob:new Uint8Array(100000)}
  `,
    input: { data: image, file: path },
  });
  const original = yield* host.result(id);
  assert.equal(original.status, "succeeded", JSON.stringify(original));
  assert.equal(original.value.type, "structured");
  assert.equal(original.value.images.length, 2);
  const first = (yield* observe(id, deadline(), { ...batch(), imageBytes: image.length })).content;
  assert.deepEqual(pictures(first), [{ type: "image", mimeType: "image/png", data: png }]);
  const report = text(first);
  assert.match(report, /preview.*report/);
  assert.match(report, /Batch image budget reached/);
  assert.match(report, new RegExp(`return execution\\(${id}\\)`));
  assert.ok(Buffer.byteLength(report) <= textBudget);
  assert.ok(!report.includes(png) && !report.includes(gif));
  const resume = yield* host.evaluate({ code: `return execution(${id})` });
  const second = (yield* observe(resume, deadline(), batch())).content;
  assert.deepEqual(pictures(second), [{ type: "image", mimeType: "image/gif", data: gif }]);
  assert.doesNotMatch(text(second), /preview|report/);
  assert.ok(Buffer.byteLength(text(second)) < 1024);
  assert.equal(pictures((yield* observe(id, deadline(), batch())).content).length, 0);

  const copy = yield* host.evaluate({
    code: `
    const v=await execution(input).result()
    return [v.tail.length,v.blob.length,v.photos[0].source.length,await v.photos[1].source.bytes().then(a=>a.length),v.more===v.photos[0],typeof v.fake.source.bytes]
  `,
    input: id,
  });
  const checked = yield* host.result(copy);
  assert.equal(checked.status, "succeeded");
  assert.deepEqual(checked.value.value, [
    48_000,
    100_000,
    image.length,
    Buffer.from(gif, "base64").length,
    true,
    "undefined",
  ]);

  const noImages = (yield* makeObserver(host, false)(id, deadline(), batch())).content;
  assert.match(text(noImages), /Model accepts text only/);
  assert.equal(pictures(noImages).length, 0);
  assert.ok(Buffer.byteLength(text(noImages)) <= textBudget);

  const same = makeObserver(host, true);
  const observed = yield* Effect.all(
    [same(id, deadline(), batch()), same(id, deadline(), batch())],
    { concurrency: "unbounded" },
  );
  assert.equal(observed.flatMap((entry) => pictures(entry.content)).length, 2);
  const bad = yield* host.evaluate({
    code: `
    return [image(new Uint8Array([0])), image(new Uint8Array(4*1024*1024+1)), image(new Uint8Array(input))]
  `,
    input: image,
  });
  const errors = (yield* observe(bad, deadline(), batch())).content;
  assert.match(text(errors), /Expected PNG.*Image exceeds 4 MiB/s);
  assert.deepEqual(pictures(errors), [{ type: "image", mimeType: "image/png", data: png }]);

  // An image consumes both a byte allowance and context. Printed output,
  // returned values and errors all spend the same text allowance.
  const mixed = yield* host.evaluate({
    code: `
    displayImage(file(input.file))
    return {photo:image(new Uint8Array(input.data)),label:"ok"}
  `,
    input: { data: image, file: path },
  });
  const shown = (yield* observe(mixed, deadline(), newBatch(6000, 20_000))).content;
  assert.deepEqual(
    pictures(shown).map((p) => p.data),
    [gif],
  );
  assert.match(text(shown), /continueWith/);
  assert.deepEqual(
    pictures((yield* observe(mixed, deadline(), batch())).content).map((p) => p.data),
    [png],
  );

  // While both normal slots are full, recover an unnamed worker and the
  // stored reply using only the references in the model's observation.
  const full = yield* testRuntime({ limits: { maxRunning: 2, reservedSlotTimeoutMs: 2000 } });
  const parent = yield* full.evaluate({
    label: "report",
    input: image.length,
    code: String.raw`
    const worker=await connect(["cat"])
    await worker.stdin.write(input+"\n")
    const reader=worker.stdout.reader()
    const size=Number(await reader.readLine())
    text("waiting for body")
    const frame=await reader.readExactly(size)
    await worker.result()
    return {cursor:reader.cursor, sample:image(frame)}
  `,
  });
  assert.deepEqual((yield* full.content(parent, 0)).parts, [
    { type: "text", text: "waiting for body" },
  ]);
  assert.equal((yield* full.usage()).running, 2);
  for (let i = 1; i <= 6; i++) {
    yield* full.retain(parent, new TextEncoder().encode(JSON.stringify({ value: i })), []);
  }
  const view = makeObserver(full, true);
  const tiny = text((yield* view(parent, 0, newBatch(128_000, 144))).content);
  assert.partialDeepStrictEqual(JSON.parse(tiny), {
    id: parent,
    status: "running",
    chunk: "waiting for body",
    continueWith: `return execution(${parent})`,
  });
  assert.doesNotMatch(tiny, /children|mcpReplies/);
  const update = text((yield* view(parent, 0, batch())).content);
  const worker = (yield* full.list()).find((job) => job.parentId === parent);
  assert.ok(worker);
  assert.partialDeepStrictEqual(JSON.parse(update), {
    children: [{ id: worker.id, kind: "process", streams: "separate" }],
    mcpReplies: [1, 2, 3, 4].map((attachment) => ({ type: "reply", id: parent, attachment })),
    moreMcpReplies: true,
  });
  assert.doesNotMatch(update, /waiting for body|"value"/);
  const finish = yield* full.evaluate({
    useReservedSlot: true,
    input: { update, image },
    code: `
    const {children, mcpReplies}=JSON.parse(input.update)
    if (children.length !== 1 || mcpReplies.length !== 4) throw Error("unexpected references")
    const reply = await byteSource(mcpReplies[3]).json()
    if (reply.value !== 4) throw Error("wrong reply")
    const child=execution(children[0].id)
    await child.stdin.end(new Uint8Array(input.image))
    return await lookup("report")
  `,
  });
  const reportResult = (yield* view(finish, deadline(), batch())).content;
  assert.doesNotMatch(text(reportResult), /"children"/);
  assert.deepEqual(pictures(reportResult), [{ type: "image", mimeType: "image/png", data: png }]);
  assert.ok(
    text(reportResult).includes(`"cursor":${String(image.length).length + 1 + image.length}`),
  );
  assert.equal((yield* full.usage()).running, 0);
  yield* full.shutdown;

  // Keep the first two calls open. Even if an earlier tool has already
  // used its allowance, every outstanding call can still send a response.
  const small = newBatch(128_000, 100, 3);
  const chunk = modelOutput(small);
  const middle = modelOutput(small);
  const end = modelOutput(small);
  chunk.failure("🍎".repeat(9000));
  const next = yield* observe(id, deadline(), small, middle);
  end.failure("🍎".repeat(9000));
  for (const part of [chunk, middle, end]) {
    part.finish();
  }
  const responses = [text(chunk.content), text(next.content), text(end.content)];
  assert.ok(responses.every((s) => s.length > 0 && s.isWellFormed()));
  assert.match(responses[1]!, /continueWith/);
  assert.equal(Buffer.byteLength(responses.join("")) + small.bytes, 300);
  assert.ok(small.bytes >= 0);
  assert.equal(small.held, 0);
  assert.equal(pictures(next.content).length, 0);

  // QuickJS live preview skips atomic image records and returns the trailing 4 KiB of text,
  // and running child references include labels when present.
  const controls = executionControls(host, () => undefined);
  const previewed = yield* host.evaluate({
    input: path,
    code: `
      displayImage(file(input));
      text("A".repeat(5000) + "TAIL_MARKER");
      const child = await connect(["cat"], { label: "named-worker" });
      await child.result();
    `,
  });
  // Wait for both output and the labeled child to appear.
  let foundLabel = false;
  for (let i = 0; i < 100; i++) {
    const refs = host.references(previewed, 4);
    if (refs.children?.length) {
      assert.partialDeepStrictEqual(refs.children[0], {
        label: "named-worker",
        kind: "process",
        streams: "separate",
      });
      foundLabel = true;
      break;
    }
    yield* Effect.sleep("10 millis");
  }
  assert.ok(foundLabel);
  const live = yield* Effect.promise(() => controls.executions([previewed]));
  const selfInfo = live.find((item) => item.id === previewed);
  assert.ok(selfInfo);
  const previewText = new TextDecoder().decode(selfInfo.output);
  assert.ok(previewText.endsWith("TAIL_MARKER"), previewText.slice(-30));
  assert.equal(selfInfo.output.byteLength, 4096);
  for (const job of yield* host.list()) {
    if (job.status === "running") {
      yield* host.cancel(job.id);
    }
  }
});
await runScenario(scenario);
