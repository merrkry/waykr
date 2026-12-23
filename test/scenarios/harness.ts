import assert from "node:assert/strict";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import type { TranscriptContext, Message } from "@earendil-works/pi-ai";
import { Deferred, Effect, Fiber, FileSystem, Stream } from "effect";
import { json } from "#agent/execution/result.js";
import type { RunEvent } from "waykr";
import { openSessionStore } from "#agent/session/store.js";
import { makeLocalEnvironment } from "#agent/environment.js";
import { runScenario, testHarness } from "./setup.js";

function provider() {
  const faux = fauxProvider({ models: [{ id: "test", input: ["text", "image"] }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, model: faux.getModel(), models };
}

const exec = (code: string, waitMs = 3000, useReservedSlot = false) =>
  fauxToolCall("exec", { code, waitMs, useReservedSlot });
const calls = (...items: Array<ReturnType<typeof exec>>) => reply(items, { stopReason: "toolUse" });
function blocks(messages: Array<Message>) {
  return messages
    .filter((m) => m.role === "toolResult")
    .flatMap((m) => m.content)
    .flatMap((b) => (b.type === "text" ? [JSON.parse(b.text)] : []));
}

const responseBytes = (messages: Array<Message>) =>
  messages
    .flatMap((m) => (m.role === "toolResult" ? m.content : []))
    .reduce((n, b) => n + (b.type === "text" ? Buffer.byteLength(b.text) : 0), 0);

const images = (messages: Array<Message>) =>
  messages.flatMap((m) =>
    m.role === "toolResult" ? m.content.filter((b) => b.type === "image") : [],
  );

const interrupt = Effect.fnUntraced(function* (by: "notification" | "user") {
  const { faux, ...options } = provider();
  const reading = yield* Deferred.make<void>();
  const peerReady = yield* Deferred.make<void>();
  const issues = yield* Deferred.make<Array<number>>();
  const peer = yield* Deferred.make<number>();
  const received = Promise.withResolvers<TranscriptContext>();
  const allowReply = Promise.withResolvers<void>();
  const harness = yield* testHarness({
    ...options,
    environment: {
      ...(yield* makeLocalEnvironment()),
      readFile(name) {
        const data: Effect.Effect<number | Array<number>> =
          name === "issues"
            ? Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(issues))
            : Effect.andThen(Deferred.succeed(peerReady, undefined), Deferred.await(peer));
        return Stream.fromEffect(
          Effect.map(data, (v) => new TextEncoder().encode(JSON.stringify(v))),
        );
      },
    },
  });
  const join =
    'const commits=[7,9]; text("joining");return (await file("issues").json()).filter(id=>commits.includes(id))';
  let firstResponse = 0;
  let lastTool = 0;
  function onEvent(event: RunEvent) {
    if (event.type === "tool_end") {
      lastTool = performance.now();
    }
    if (event.type === "text_delta" && lastTool) {
      firstResponse = performance.now();
    }
  }
  faux.setResponses([
    reply(
      [
        fauxThinking("test\nplan"),
        exec(join, 1_800_000),
        exec('return file("peer").json()', 1_800_000),
      ],
      {
        stopReason: "toolUse",
      },
    ),
    async (ctx) => {
      received.resolve(ctx);
      await allowReply.promise;
      return reply([{ type: "text", text: "received", textSignature: "opaque signature" }]);
    },
  ]);
  const run = yield* Effect.forkChild(Effect.promise(() => harness.run("join", { onEvent })));
  yield* Deferred.await(reading);
  yield* Deferred.await(peerReady);
  const eventTime = performance.now();
  if (by === "user") {
    harness.steer("exclude fixed issues");
  } else {
    const ci = yield* harness.runtime.evaluate({ code: 'notify("CI done");return 7' });
    yield* harness.runtime.result(ci);
  }
  const { messages } = yield* Effect.promise(() => received.promise);
  const [a, b] = blocks(messages);
  assert.equal(a.status, "running");
  assert.equal(a.continueWith, `return execution(${a.id}).observe()`);
  assert.equal(a.chunk, "joining");
  assert.equal(b.status, "running");
  assert.deepEqual(
    messages.slice(-3).map((m) => m.role),
    ["toolResult", "toolResult", "user"],
  );
  assert.match(
    JSON.stringify(messages.at(-1)?.content),
    by === "user" ? /exclude fixed issues/ : /CI done/,
  );
  assert.ok(lastTool >= eventTime);
  yield* Deferred.succeed(issues, [7, 9, 11]);
  assert.deepEqual(yield* harness.runtime.result(a.id), {
    status: "succeeded",
    value: json([7, 9]),
  });
  assert.equal((yield* harness.runtime.observe(b.id)).status, "running");
  yield* Deferred.succeed(peer, 42);
  allowReply.resolve();
  yield* Fiber.join(run);
  assert.equal(faux.state.callCount, 2);
  assert.ok(firstResponse >= lastTool);
  faux.setResponses([reply("done")]);
  yield* Effect.promise(() => harness.run("finish"));
  assert.equal(messages[0]?.role, "system");
  assert.ok(messages[0].content.length);
  assert.deepEqual(
    messages[0].toolsAdded?.map((t) => t.name),
    ["exec"],
  );
  const history = yield* harness.store.query("select role, content from events order by sequence");
  assert.equal(history.length, 9);
  assert.deepEqual(
    history.slice(6).map((row) => row.role),
    ["assistant", "user", "assistant"],
  );
  assert.match(String(history[6]?.content), /received/);
  assert.match(String(history[8]?.content), /done/);
  assert.doesNotMatch(JSON.stringify(history), /thinking|test\\nplan|opaque signature/);
  assert.deepEqual(history[5], {
    role: by === "notification" ? "notice" : "user",
    content: JSON.stringify([{ type: "text", text: messages[5]?.content }]),
  });
  assert.deepEqual(yield* harness.runtime.result(b.id), { status: "succeeded", value: json(42) });

  let resumed: Array<Message> = [];
  faux.setResponses([
    calls(exec(a.continueWith)),
    ({ messages }) => {
      resumed = messages.slice(-1);
      return reply("done");
    },
  ]);
  yield* Effect.promise(() => harness.run("continue the join"));
  const result = blocks(resumed);
  assert.equal(result.at(-2).id, a.id);
  assert.equal(result.at(-2).chunk, undefined);
  assert.deepEqual(result.at(-1).result.value, [7, 9]);
});

const lookup = Effect.fnUntraced(function* () {
  const { faux, ...options } = provider();
  const harness = yield* testHarness(options);
  const code = `const child = await spawn({runtime: "quickjs", code: 'return api("Job.content")'})
    const [index, miss, help] = await Promise.all([api(), api("missing"), child.result()])
    return {child: child.id, index, miss, help}`;
  let context: Array<Message> = [];
  faux.setResponses([
    calls(exec(code)),
    ({ messages }) => {
      context = messages.slice();
      return reply("ok");
    },
  ]);
  yield* Effect.promise(() => harness.run("look up content"));
  assert.deepEqual(
    context.map((message) => message.role),
    ["system", "user", "assistant", "toolResult"],
  );
  const [{ id }, { result }] = blocks(context);
  const { child, index, miss, help } = result.value;
  assert.notEqual(child, id);
  assert.match(index, /spawn/);
  assert.match(miss, /No matching/);
  assert.match(help, /read\(options.*Promise<ContentChunk<R>>/);
  assert.match(help, /omittedBytes/);
  assert.doesNotMatch(help, /declare function bash/);
});

const replay = Effect.fnUntraced(function* () {
  const { faux, ...options } = provider();
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* fs.makeTempDirectoryScoped()) + "/history.db";
  let executions = 0;
  const environment = {
    ...(yield* makeLocalEnvironment()),
    readFile: () =>
      Stream.fromEffect(
        Effect.sync(() => {
          executions++;
          return new TextEncoder().encode("only the length should be visible");
        }),
      ),
  };
  const { id, previous } = yield* Effect.scoped(
    Effect.gen(function* () {
      const store = yield* openSessionStore(path);
      const h = yield* testHarness({ ...options, store, environment });
      let previous = 0;
      faux.setResponses([
        calls(exec('return (await file("private").text()).length')),
        ({ messages }) => {
          previous = blocks(messages)[0].id;
          return reply("counted");
        },
      ]);
      yield* Effect.promise(() => h.run("count the characters"));
      assert.ok(previous > 0);
      return { id: h.sessionId, previous };
    }),
  );
  const store = yield* openSessionStore(path);
  const resumed = yield* testHarness({ ...options, store, sessionId: id, environment });
  const branch = yield* store.fork(id);
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(directory + "/marker", "new environment");
  const fork = yield* testHarness({
    ...options,
    store,
    sessionId: branch,
    environment: yield* makeLocalEnvironment(directory),
  });
  const live = yield* resumed.runtime.evaluate({ code: "return 19" });
  assert.notEqual(live, previous);
  assert.equal((yield* Effect.flip(resumed.runtime.result(previous)))._tag, "UnknownExecution");
  assert.equal((yield* Effect.flip(fork.runtime.cancel(live)))._tag, "UnknownExecution");
  assert.deepEqual(yield* resumed.runtime.result(live), { status: "succeeded", value: json(19) });
  let restored: Array<Message> = [];
  let result: Array<Message> = [];
  faux.setResponses([
    ({ messages }) => {
      restored = messages.slice();
      return calls(
        exec(`const {sessionId,sql}=await history.schema()
        const previous=await history.query("SELECT DISTINCT session_id FROM blocks WHERE text LIKE ? ORDER BY session_id",["%count the characters%"])
        const child=await spawn({runtime:"quickjs",code:"return history.query('select count(*) as n from sessions')"})
        return {sessionId,previous,n:await child.result(),tables:sql.includes("events") && sql.includes("block_index") && !/event_replay|runs|requests|prompt_keys/.test(sql),marker:await file("marker").text()}`),
      );
    },
    ({ messages }) => {
      result = messages.slice();
      return reply("found");
    },
  ]);
  yield* Effect.promise(() => fork.run("search"));
  assert.deepEqual(
    restored.map((m) => m.role),
    ["system", "user", "assistant", "toolResult", "assistant", "user", "user"],
  );
  const notice = restored.at(-2);
  assert.ok(notice && typeof notice.content === "string");
  const text = notice.content;
  assert.match(text, /^\[Waykr fork notice\]/);
  assert.ok(text.includes(id));
  assert.match(text, /execution IDs/i);
  assert.match(text, /files/i);
  assert.deepEqual(result.slice(0, restored.length), restored);
  assert.equal(blocks(restored)[0].id, previous);
  assert.equal(blocks(restored)[1].result.value, "only the length should be visible".length);
  assert.deepEqual(blocks(result).at(-1)?.result?.value, {
    sessionId: branch,
    previous: [id, branch].sort().map((session_id) => ({ session_id })),
    n: [{ n: 2 }],
    tables: true,
    marker: "new environment",
  });
  faux.setResponses([reply("original")]);
  yield* Effect.promise(() => resumed.run("continue here"));
  assert.equal(executions, 1);
  const all = yield* store.query("select * from events order by sequence");
  assert.doesNotMatch(JSON.stringify(all), /only the length should be visible/);
  assert.deepEqual(
    yield* store.query(
      "select role, count(*) as n from events where session_id=? group by role order by role",
      [id],
    ),
    [
      { role: "assistant", n: 3 },
      { role: "system", n: 1 },
      { role: "toolResult", n: 1 },
      { role: "user", n: 2 },
    ],
  );
  const reopened = yield* testHarness({ ...options, store, sessionId: branch });
  let context: Array<Message> = [];
  faux.setResponses([
    ({ messages }) => {
      context = messages.slice();
      return reply("continued");
    },
  ]);
  yield* Effect.promise(() => reopened.run("continue the fork"));
  assert.deepEqual(context.slice(0, restored.length), restored);
  assert.equal(context.filter((m) => m.content === text).length, 1);
  const inherited = context.slice(1);
  const nested = yield* testHarness({
    ...options,
    store,
    sessionId: yield* store.fork(branch),
    systemPrompt: "Nested prompt",
  });
  faux.setResponses([
    ({ messages }) => {
      context = messages.slice();
      return reply("ok");
    },
  ]);
  yield* Effect.promise(() => nested.run("continue again"));
  assert.equal(getCurrentSystemPrompt(context), "Nested prompt");
  assert.deepEqual(context.slice(1, 1 + inherited.length), inherited);
  assert.equal(context.filter((m) => m.content === text).length, 1);
  assert.ok(JSON.stringify(context.at(-2)).includes(branch));
});

const scenario = Effect.gen(function* () {
  yield* replay();
  yield* lookup();
  yield* interrupt("user");
  yield* interrupt("notification");
  const { faux, ...options } = provider();
  const h = yield* testHarness({
    ...options,
    systemPrompt: "Custom prompt",
    limits: { maxQuickJS: 2 },
  });
  const requests: Array<Array<Message>> = [];
  const capture = (ctx: TranscriptContext) => {
    requests.push(ctx.messages.slice());
    return reply("ok");
  };
  const prompt = (s: string) => Effect.promise(() => h.run(s));

  const note = yield* h.runtime.evaluate({
    code: `
      for (let i = 0; i < 12; i++) notify("idle message " + i)
      notify("long " + "x".repeat(5000))
      const ref = await publish({marker:"hidden"}, "matches")
      notify(JSON.stringify(await publish([1, 2], "counts")))
      notify("escaped " + JSON.stringify(ref) + "\\u0000".repeat(6000))
      notify("after overflow")
    `,
  });
  yield* h.runtime.result(note);
  const reader = yield* h.runtime.evaluate({
    input: note,
    code: 'return (await execution(input).publication("matches")).value()',
  });
  assert.deepEqual(yield* h.runtime.result(reader), {
    status: "succeeded",
    value: json({ marker: "hidden" }),
  });
  assert.equal(faux.state.callCount, 0);
  faux.setResponses([capture, capture]);
  yield* prompt("next");
  yield* prompt("later");
  assert.equal(requests[0]?.[0]?.content, "Custom prompt");
  const notices = requests[0]?.at(-1)?.content;
  assert.ok(typeof notices === "string");
  assert.match(notices, /idle message 11/);
  assert.match(notices, /long x{5000}/);
  assert.match(notices, /counts/);
  assert.doesNotMatch(notices, /escaped |matches|hidden/);
  assert.match(notices, /after overflow/);
  assert.match(notices, /"dropped":1/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /idle message/);

  const fs = yield* FileSystem.FileSystem;
  const file = (yield* fs.makeTempDirectoryScoped()) + "/hello.js";
  const line = "const greet = name => `Hello, ${name}!`";
  const patch = `*** Begin Patch\n*** Add File: ${file}\n+${line}\n*** End Patch`;
  faux.setResponses([
    calls(exec(`return apply_patch(${JSON.stringify(patch)})`)),
    calls(exec(`return file(${JSON.stringify(file)}).text()`)),
    capture,
  ]);
  yield* prompt("write and read a template literal");
  const [created, summary, , read] = blocks(requests.at(-1)!.slice(-3));
  assert.deepEqual(summary.result.value, [`A ${file}`]);
  assert.equal(read.result.value, line + "\n");
  assert.deepEqual(yield* h.runtime.result(created.id), {
    status: "succeeded",
    value: json([`A ${file}`]),
  });

  faux.setResponses([
    calls(
      exec(
        'const job=await bash("printf abc; exit 7"); await job.content.reader().read();return job.observe()',
      ),
    ),
    capture,
  ]);
  yield* prompt("run");
  const [root, ref, target, exit] = blocks(requests.at(-1)!).slice(-4);
  assert.equal(root.kind, "quickjs");
  assert.equal(ref.result.executionId, target.id);
  assert.equal(target.chunk, "abc");
  assert.deepEqual(exit.result.value, { exitCode: 7 });
  faux.setResponses([calls(exec(`return execution(${target.id}).observe()`)), capture]);
  yield* prompt("resume");
  const repeated = blocks(requests.at(-1)!).at(-2);
  assert.equal(repeated.id, target.id);
  assert.equal(repeated.chunk, undefined);
  assert.equal(repeated.eof, true);

  // The outer deadline covers the initial script and the process it returns.
  faux.setResponses([
    calls(
      exec('return (await bash("printf ready; cat", {stdin:{type:"interactive"}})).observe()', 500),
    ),
    capture,
  ]);
  yield* prompt("start interactive process");
  const ready = blocks(requests.at(-1)!.slice(-1)).at(-1);
  assert.equal(ready.kind, "process");
  assert.equal(ready.status, "running");
  assert.equal(ready.chunk, "ready");
  assert.equal(ready.continueWith, `return execution(${ready.id}).observe()`);
  faux.setResponses([calls(exec(ready.continueWith, 0)), capture]);
  yield* prompt("poll without waiting");
  const polling = blocks(requests.at(-1)!.slice(-1));
  const poll = polling.at(-1);
  assert.equal(poll.status, "running");
  assert.equal(poll.chunk, undefined);
  assert.ok(poll.continueWith);
  // A zero wait can return before the polling script frees its slot.
  assert.deepEqual(yield* h.runtime.result(polling[0].id), {
    status: "succeeded",
    value: { type: "execution", value: ready.id },
  });
  faux.setResponses([
    calls(
      exec(`
    const p = execution(${ready.id})
    await p.stdin.write("done")
    await p.stdin.close()
    await p.result()
    const page = await p.content.reader().read()
    if (page.parts[0].text !== "readydone") throw Error("missing script output")
    return p.observe()
  `),
    ),
    capture,
  ]);
  yield* prompt("finish once");
  const finished = blocks(requests.at(-1)!.slice(-1));
  assert.equal(finished.at(-2).id, ready.id);
  assert.equal(finished.at(-2).chunk, "done");
  assert.deepEqual(finished.at(-1).result.value, { exitCode: 0 });

  faux.setResponses([calls(exec('return "x".repeat(20000)')), capture]);
  yield* prompt("large");
  const large = blocks(requests.at(-1)!).at(-1);
  assert.equal(large.result.value, "x".repeat(20_000));
  assert.deepEqual(yield* h.runtime.result(large.id), {
    status: "succeeded",
    value: json("x".repeat(20_000)),
  });

  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const pixels = yield* h.runtime.evaluate({
    code: "return new Uint8Array(input)",
    input: [...Buffer.from(png, "base64")],
  });
  yield* h.runtime.result(pixels);
  const pixel = `displayImage({type:"result", id:${pixels}})`;
  faux.setResponses([calls(exec(`${pixel};text("between");${pixel}`), exec(pixel)), capture]);
  yield* prompt("compare images");
  const shown = requests
    .at(-1)!
    .slice(-2)
    .flatMap((m) => (m.role === "toolResult" ? m.content : []));
  assert.deepEqual(
    shown.filter((b) => b.type === "image"),
    Array.from({ length: 3 }, () => ({ type: "image", mimeType: "image/png", data: png })),
  );
  assert.deepEqual(
    shown
      .flatMap((b) => (b.type === "image" ? ["image"] : [JSON.parse(b.text).chunk]))
      .filter(Boolean),
    ["image", "between", "image", "image"],
  );

  // Both fit separately, but only one can be delivered in this batch.
  const path = file + ".png";
  yield* fs.writeFile(
    path,
    Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(2 * 1024 * 1024)]),
  );
  const largeImage = `displayImage(file(${JSON.stringify(path)}))`;
  faux.setResponses([calls(exec(largeImage), exec(largeImage)), capture]);
  yield* prompt("compare large images");
  const pair = requests.at(-1)!.slice(-2);
  assert.equal(images(pair).length, 1);
  const deferred = blocks(pair).find((b) => b.continueWith);
  assert.ok(deferred);
  faux.setResponses([calls(exec(deferred.continueWith)), capture]);
  yield* prompt("show remaining image");
  assert.equal(images(requests.at(-1)!.slice(-1)).length, 1);
  faux.setResponses([calls(exec(deferred.continueWith)), capture]);
  yield* prompt("check for duplicates");
  assert.equal(images(requests.at(-1)!.slice(-1)).length, 0);

  const noisy = () => exec('text("a".repeat(20000));return "b".repeat(20000)');
  faux.setResponses([calls(noisy(), noisy()), capture]);
  yield* prompt("parallel output");
  const pairText = requests.at(-1)!.slice(-2);
  assert.ok(responseBytes(pairText) <= 32_768);
  assert.ok(responseBytes(pairText) > 32_000);
  const output = blocks(pairText);
  const clipped = output.find((x) => x.continueWith);
  assert.ok(clipped);
  faux.setResponses([calls(exec(clipped.continueWith)), capture]);
  yield* prompt("remaining output");
  const rest = blocks(requests.at(-1)!.slice(-1)).find((x) => x.id === clipped.id && x.chunk);
  assert.equal((clipped.chunk ?? "") + rest.chunk, "a".repeat(20_000));

  faux.setResponses([calls(exec('text((String.fromCharCode(0) + "🍎").repeat(5000))')), capture]);
  yield* prompt("escaped output");
  const escaped = requests.at(-1)!.slice(-1);
  assert.ok(responseBytes(escaped) <= 32_768);
  const part = blocks(escaped)[0];
  assert.equal(part.eof, false);
  faux.setResponses([calls(exec(part.continueWith)), capture]);
  yield* prompt("resume escaped output");
  const tail = blocks(requests.at(-1)!.slice(-1)).find((x) => x.id === part.id && x.chunk);
  assert.equal(part.chunk + tail.chunk, "\0🍎".repeat(5000));
  assert.equal(tail.eof, true);

  faux.setResponses([calls(exec('return (String.fromCharCode(34) + "🍎").repeat(8000)')), capture]);
  yield* prompt("escaped preview");
  const preview = requests.at(-1)!.slice(-1);
  assert.ok(responseBytes(preview) <= 32_768);
  const item = blocks(preview).at(-1);
  const full = '"🍎'.repeat(8000);
  assert.ok(item.result.preview.length > 0);
  assert.ok(JSON.stringify(full).startsWith(item.result.preview));
  assert.equal(item.result.byteLength, Buffer.byteLength(JSON.stringify(full)));
  assert.deepEqual(yield* h.runtime.result(item.id), { status: "succeeded", value: json(full) });

  let code = "return 42";
  for (let i = 0; i < 18; i++) {
    const id = yield* h.runtime.evaluate({ code });
    yield* h.runtime.result(id);
    code = `return execution(${id}).observe()`;
  }
  faux.setResponses([calls(exec(code)), capture]);
  yield* prompt("follow explicit observations");
  assert.equal(blocks(requests.at(-1)!.slice(-1)).at(-1).result.value, 42);

  faux.setResponses([
    calls(exec("const me=(await list()).at(-1); return execution(me.id).observe()")),
    capture,
  ]);
  yield* prompt("cycle");
  assert.match(blocks(requests.at(-1)!.slice(-1)).at(-1).error, /Cyclic/);

  faux.setResponses([calls(exec("while(true){}", 10)), capture]);
  yield* prompt("busy");
  const busy = blocks(requests.at(-1)!).at(-1);
  assert.equal(busy.status, "running");
  const other = yield* h.runtime.evaluate({ code: "while(true){}" });
  faux.setResponses([
    calls(exec("return 1")),
    calls(exec(`await execution(${busy.id}).cancel();return 5`, 3000, true)),
    capture,
  ]);
  yield* prompt("recover");
  assert.match(JSON.stringify(requests.at(-1)), /useReservedSlot: true/);
  assert.equal(blocks(requests.at(-1)!.slice(-1)).at(-1).result.value, 5);
  assert.deepEqual(yield* h.runtime.result(busy.id), { status: "cancelled" });
  yield* h.runtime.cancel(other);
});
await runScenario(scenario);
