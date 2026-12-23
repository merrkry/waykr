import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { Effect, FileSystem, Schema, Stream } from "effect";
import type { ExecutionTrace } from "#agent/execution/diagnostics.js";
import { AttachmentSource } from "#agent/execution/source.js";
import { makeObserver } from "#agent/harness/observe.js";
import { newBatch } from "#agent/harness/presentation.js";
import { runScenario, testHarness } from "./setup.js";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const faux = fauxProvider({ models: [{ id: "media", input: ["text", "image"] }] });
const models = createModels();
models.setProvider(faux.provider);

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const media = {
    transport: "stdio" as const,
    executable: "node",
    cwd,
    args: [fileURLToPath(new URL("./mcp-server.js", import.meta.url))],
    env: { WAYKR_SERVER: "media" },
    maxMessageBytes: 2 * 1024 * 1024,
  };
  const events: Array<ExecutionTrace> = [];
  const h = yield* testHarness({
    trace: (event) => events.push(event),
    model: faux.getModel(),
    models,
    limits: { historyBytes: 4 * 1024 * 1024 },
    mcpServers: { media, source: media },
  });
  const { runtime } = h;
  const calls = Effect.map(
    fs.readFileString(cwd + "/media.log"),
    (log) => log.split("tools/call").length - 1,
  );
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* runtime.result(yield* runtime.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.ok(result.value.type === "json" || result.value.type === "structured");
    return result.value.value;
  });
  let observed: Array<ToolResultMessage> = [];
  const code = `
   const reply=await (await mcp.media.plot({query:"mixed"})).result()
   const raw=await reply.json()
   raw.content[1].data="changed"
   const reader=reply.source.content.reader()
   const first=await reader.read({maxBytes:16})
   if (first.parts[0].text !== "internal caption") throw Error("missing text")
   const cursor=reader.cursor
   const {parts}=await reader.read()
   const picture=parts[0].reference.source
   const p=await bash("wc -c",{stdin:picture})
   text("before")
   displayImage(picture)
   text("after")
   return {reply,cursor,picture,size:Number(await p.output.text())}
 `;
  faux.setResponses([
    reply(fauxToolCall("exec", { code, waitMs: 3000 }), { stopReason: "toolUse" }),
    (ctx) => {
      observed = ctx.messages.filter((m) => m.role === "toolResult");
      return reply("ok");
    },
  ]);
  assert.equal((yield* Effect.promise(() => h.run("show one plot"))).reason, "completed");
  const owner = (yield* runtime.list()).find((r) => r.kind === "quickjs");
  assert.ok(owner);
  const saved = yield* runtime.result(owner.id);
  assert.equal(saved.status, "succeeded", JSON.stringify(saved));
  assert.equal(saved.value.type, "structured");
  const data = saved.value.value;
  assert.ok(data && typeof data === "object" && "size" in data);
  assert.equal(data.size, Buffer.from(png, "base64").length);
  assert.equal(yield* calls, 1);
  assert.equal(observed.length, 1);
  const shown = observed[0]!.content;
  const updates = shown.flatMap((p) => (p.type === "text" ? [p.text] : []));
  const mcpJob = (yield* runtime.children(owner.id)).find((j) => j.kind === "mcp");
  assert.ok(mcpJob);
  assert.deepEqual(
    events.filter((r) => r.type === "read" && r.source === "attachment"),
    [{ type: "read", id: mcpJob.id, caller: owner.id, source: "attachment", bytes: data.size }],
  );
  assert.partialDeepStrictEqual(mcpJob, { server: "media", tool: "plot", status: "succeeded" });
  assert.doesNotMatch(updates.join(""), /internal caption/);
  assert.deepEqual(
    shown.filter((p) => p.type === "image"),
    [{ type: "image", mimeType: "image/png", data: png }],
  );
  const display = JSON.stringify(shown);
  assert.match(display, /before.*image\/png.*after/);
  assert.doesNotMatch(
    display,
    /caption|private trace|notes|R0lGODlh|details|AQID|structuredContent/,
  );
  const stored = (yield* h.store.open(h.sessionId)).context.entries
    .map((e) => e.message)
    .filter((m) => m.role === "toolResult");
  assert.deepEqual(stored, observed);

  const inspect = yield* runtime.evaluate({
    useReservedSlot: true,
    code: `
    const saved = await execution(${owner.id}).result()
    const children = await execution(${owner.id}).children()
    const plot = children.find(j => j.kind === "mcp" && j.tool === "plot")
    const {source} = await execution(plot.id).result()
    const {parts} = await source.content.reader({cursor:saved.cursor}).read()
    const picture = parts[0].reference.source
    const chunk = await picture.byteReader().read({maxBytes:4})
    return [typeof mcp, (await source.json()).structuredContent, [...chunk.data],
      (await picture.bytes()).length, (await api("byteSource")).includes("AttachmentRef")]
  `,
  });
  assert.deepEqual(yield* runtime.result(inspect), {
    status: "succeeded",
    value: { type: "json", value: ["function", { code: 37 }, [137, 80, 78, 71], data.size, true] },
  });
  assert.equal(yield* calls, 1);

  const second = yield* run(
    `
   const saved=await execution(input).result()
   const reply=saved.reply.source
   const {parts,eof}=await reply.content.reader({cursor:saved.cursor}).read()
   const first=saved.picture
   const other=parts[2].reference.source
   const [a,b]=await Promise.all([first.byteReader().read({maxBytes:4}), first.byteReader().read({maxBytes:4})])
   a.data[0]=0
   const raw=await saved.reply.json()
   return [saved.reply.isError, raw.content[0].text,raw.content[1].data,raw.structuredContent,raw._meta,eof,
     parts.map(p=>p.type==="text"?p.text:p.reference.type),
     [...b.data],(await first.bytes())[0], [...await parts[3].reference.source.bytes()],
     await parts[4].reference.source.text(),[...await parts[5].reference.source.bytes()],parts[6].reference.uri,
     "source" in parts[6].reference, image(other)]
 `,
    owner.id,
  );
  assert.deepEqual(second, [
    false,
    "internal caption",
    png,
    { code: 37 },
    { trace: "private trace" },
    true,
    ["image", "second caption", "image", "audio", "resource", "resource", "resource_link"],
    [137, 80, 78, 71],
    137,
    [1, 2, 3],
    "notes 文",
    [0, 255],
    "https://example.invalid/details",
    false,
    { type: "image", image: 0 },
  ]);
  const child = (yield* runtime.list()).at(-1)!;
  const observe = makeObserver(runtime, true);
  const deferred = yield* observe(child.id, performance.now() + 2000, {
    ...newBatch(128_000, 20_000),
    imageBytes: 0,
  });
  assert.match(JSON.stringify(deferred.content), /continueWith/);
  const resumed = yield* observe(child.id, performance.now() + 2000, newBatch(128_000, 20_000));
  assert.deepEqual(
    resumed.content.filter((p) => p.type === "image"),
    [{ type: "image", mimeType: "image/gif", data: gif }],
  );
  assert.equal(yield* calls, 1);
  // Process admission may wait after preparing stdin. Opening the stream
  // must not pin any of the attachment past release.
  const pending = yield* runtime.source(Schema.decodeUnknownSync(AttachmentSource)(data.picture));
  yield* runtime.release(owner.id);
  assert.deepEqual(
    yield* run(
      `
    const job=execution(input)
    const result=await job.result()
    return [(await result.json()).structuredContent, (await job.content.reader().read()).parts[0].text]
  `,
      mcpJob.id,
    ),
    [{ code: 37 }, "internal caption"],
  );
  yield* runtime.release(mcpJob.id);
  // A returned attachment references its owner. It does not duplicate the
  // bytes or reissue the MCP request when another observer asks for it.
  const expired = yield* makeObserver(runtime, true)(
    child.id,
    performance.now() + 2000,
    newBatch(128_000, 20_000),
  );
  assert.match(JSON.stringify(expired.content), /imageError.*ExecutionExpired/);
  assert.ok(expired.content.every((part) => part.type === "text"));
  assert.match(String(yield* Effect.flip(Stream.runCollect(pending))), /ExecutionExpired/);
  const consumer = yield* runtime.spawn({ executable: "wc", args: ["-c"], stdin: pending });
  const outcome = yield* runtime.result(consumer);
  assert.equal(outcome.status, "failed");
  assert.match(JSON.stringify(outcome.error), /ExecutionExpired/);
  assert.deepEqual(
    yield* run(
      `
   const source=byteSource(input.picture)
   return Promise.all([source.bytes(),source.byteReader().read(),byteSource(input.reply.source).content.reader().read(),bash("cat",{stdin:source})].map(p=>p.catch(e=>[e.name,e.id])))
 `,
      data,
    ),
    Array.from({ length: 4 }, () => ["ExecutionExpired", mcpJob.id]),
  );
  assert.equal(yield* calls, 1);

  assert.deepEqual(
    yield* run(`
   const r=await (await mcp("media","plot",{query:"binary"})).result()
   const tooLargeJson=await r.json().catch(e=>e.message.includes("1 MiB"))
   const source=(await r.source.content.reader().read()).parts[0].reference.source
   const length=await bash("wc -c",{stdin:source})
   const count=await bash("wc -c",{stdin:r.source})
   const tooLarge=await source.bytes().catch(e=>e.message.includes("1 MiB"))
   let n=0
   for await (const chunk of source.byteReader()) n+=chunk.length
   return [Number(await length.output.text()),Number(await count.output.text())>n,n,tooLarge,tooLargeJson]
 `),
    [1_048_577, true, 1_048_577, true, true],
  );
  assert.equal(yield* calls, 2);
  assert.deepEqual(
    yield* run(`
   const a=await (await mcp.media.plot({query:"failure"})).result()
   const b=await (await mcp.media.plot({query:"other"})).result()
   const reader=a.source.content.reader()
   await reader.read()
   const wrong=await b.source.content.reader({cursor:reader.cursor}).read().catch(e=>e.message.includes("cursor"))
   return [a.isError,(await a.json()).isError,b.isError,wrong]
 `),
    [true, true, false, true],
  );
  assert.equal(yield* calls, 4);
  const input = { query: "fields", as: "source", source: true, mode: "inline" };
  const handle = yield* run("return (await mcp.source.source(input)).result()", input);
  assert.ok(handle && typeof handle === "object" && "source" in handle);
  assert.deepEqual(Object.keys(handle).sort(), ["isError", "source"]);
  assert.deepEqual(
    yield* run("return (await byteSource(input.source).json()).structuredContent", handle),
    { name: "source", input },
  );
  assert.deepEqual(
    yield* run(
      `
      const reply=await (await mcp("media", "then", input)).result()
      const failed=await Promise.all([
        mcp.media.plot(input, {as:"source"}), mcp("media", "then", null)
      ].map(p=>p.then(()=>false,()=>true)))
      const guide = await api("McpReply")
      return [(await reply.json()).structuredContent,failed,guide.includes("reply.source.content.reader()")]
    `,
      input,
    ),
    [{ name: "then", input }, [true, true], true],
  );
  assert.equal(yield* calls, 6);
  const inputs = (yield* fs.readFileString(cwd + "/media.log"))
    .split("\n")
    .filter((line) => line.startsWith("{"));
  assert.deepEqual(inputs, [JSON.stringify(input), JSON.stringify(input)]);
  assert.deepEqual(
    yield* run(`
      const {source:old}=await (await mcp.media.plot({query:"binary"})).result()
      const child=(await old.content.reader().read()).parts[0].reference.source
      const {source:current}=await (await mcp.media.plot({query:"binary"})).result()
      const expired=await Promise.all([old.byteReader().read(),old.content.reader().read(),child.bytes()]
        .map(p=>p.catch(e=>[e.name,e.id === old.id])))
      return [expired,(await current.content.reader().read()).parts.length]
    `),
    [Array.from({ length: 3 }, () => ["AttachmentExpired", true]), 1],
  );
  assert.equal(yield* calls, 8);
});
await runScenario(scenario);
