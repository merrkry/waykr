import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { openLocalHost } from "../../src/host.js";
import { openHost } from "../../src/index.js";
import type { RunEvent } from "../../src/index.js";

const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const options = { model: faux.getModel() };
const edit = fauxToolCall("exec", { code: 'return bash("echo hello >> answer")' });

async function independent() {
  await using host = await openHost();
  const settings = { model: { provider: "openai", id: "gpt-5.2" } };
  await assert.rejects(host.resumeSession("unknown", settings), /Unknown session/);
  const a = await host.createSession(settings);
  const b = await host.createSession(settings);
  assert.notEqual(a.sessionId, b.sessionId);
  const entered = Promise.withResolvers<void>();
  const first = a.run("waiting", {
    onEvent() {
      entered.resolve();
      return new Promise<never>(() => {});
    },
  });
  await entered.promise;
  assert.equal((await b.run("skip", { timeoutMs: 0 })).reason, "timeout");
  await b.close();
  await assert.rejects(a.run("still busy"), /already active/);
  await Promise.all([a.close(), a.close()]);
  assert.equal((await first).reason, "aborted");
  const opening = host.resumeSession(a.sessionId, settings);
  await assert.rejects(host.resumeSession(a.sessionId, settings), /already active/);
  const resumed = await opening;
  await host.close();
  await assert.rejects(resumed.run("closed"), /closed/i);
  await assert.rejects(host.createSession(settings), /disposed/i);
}

async function scored(cwd: string) {
  const firstHost = await openLocalHost({ dataDir: cwd }, models);
  const agent = await firstHost.createSession({ ...options, cwd });
  const events: Array<RunEvent> = [];
  faux.setResponses([
    reply(edit, { stopReason: "toolUse" }),
    reply([], { stopReason: "error", errorMessage: "prompt is too long" }),
    reply("The command has already run."),
    reply("done"),
  ]);
  const result = await agent.run("Append hello once.", {
    async onEvent(event) {
      await setImmediate();
      events.push(event);
    },
  });
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "done");
  assert.equal(result.toolCalls, 1);
  assert.equal(result.requests, 4);
  assert.ok(result.usage.totalTokens > 0);
  assert.equal(result.retries, 1);
  assert.equal(result.compactions, 1);
  assert.equal(result.afterSequence, 1);
  assert.equal(result.throughSequence, 6);
  assert.equal(events.at(0)?.type, "run_start");
  assert.equal(events.at(-1)?.type, "run_end");
  assert.ok(events.every((e) => e.runId === result.runId && e.sessionId === agent.sessionId));
  assert.ok(events.some((e) => e.type === "tool_end" && !e.isError && e.executionId));
  assert.equal(events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join(""), "done");
  assert.equal(await readFile(join(cwd, "answer"), "utf8"), "hello\n");
  await firstHost.close();

  await using host = await openLocalHost({ dataDir: cwd }, models);
  await using resumed = await host.resumeSession(result.sessionId, { ...options, cwd });
  const { text: _text, ...metadata } = result;
  assert.deepEqual(await resumed.getRun(result.runId), metadata);
  const first = await resumed.getRequests(result.runId, 0, 2);
  const requests = [...first, ...(await resumed.getRequests(result.runId, first[1]!.index))];
  assert.deepEqual(
    requests.map((r) => [r.purpose, r.attempt, r.stopReason]),
    [
      ["conversation", 1, "toolUse"],
      ["conversation", 1, "error"],
      ["summary", 1, "stop"],
      ["conversation", 2, "stop"],
    ],
  );
  assert.equal(requests[0]?.maxTokens, undefined);
  assert.ok(requests[2]?.maxTokens);
  assert.ok(
    requests.every(
      (r) =>
        r.endedAt >= r.startedAt && r.startedAt >= result.startedAt && r.endedAt <= result.endedAt,
    ),
  );
  assert.equal(
    requests.reduce((sum, r) => sum + (r.usage?.totalTokens ?? 0), 0),
    result.usage.totalTokens,
  );
  assert.doesNotMatch(JSON.stringify(requests), /prompt is too long|Append hello|answer/);
  await assert.rejects(host.resumeSession(result.sessionId, options), /already active/);
  faux.setResponses([reply(edit, { stopReason: "length" })]);
  let delivered = 0;
  const incomplete = await resumed.run("try another edit", {
    onEvent() {
      delivered++;
      return Promise.reject(new Error("broken consumer"));
    },
  });
  assert.equal(delivered, 1);
  assert.equal(incomplete.reason, "length");
  assert.equal(incomplete.toolCalls, 0);
  // Only the input and the truncated reply occurred. There is no tool observation.
  assert.equal(incomplete.throughSequence - incomplete.afterSequence, 2);
  assert.equal(await readFile(join(cwd, "answer"), "utf8"), "hello\n");

  await resumed.close();
  await using replay = await host.resumeSession(result.sessionId, { ...options, cwd });
  let tail: Array<string> = [];
  faux.setResponses([
    ({ messages }) => {
      tail = messages.slice(-2).map((m) => String(m.content));
      return reply("ok");
    },
  ]);
  assert.equal((await replay.run("continue")).reason, "completed");
  assert.deepEqual(tail, ["try another edit", "continue"]);
  faux.setResponses([
    reply(fauxToolCall("exec", { code: 'return history.query("SELECT record FROM requests")' }), {
      stopReason: "toolUse",
    }),
    ({ messages }) => reply(JSON.stringify(messages.at(-1)?.content)),
  ]);
  const denied = await replay.run("inspect diagnostics");
  assert.equal(denied.reason, "completed");
  assert.match(denied.text, /not authorized|prohibited/i);
  faux.setResponses([
    reply(fauxToolCall("exec", { ...edit.arguments, management: "false" }), {
      stopReason: "toolUse",
    }),
    ({ messages }) => reply(JSON.stringify(messages.at(-1))),
  ]);
  const invalid = await replay.run("Invalid tool arguments");
  assert.equal(invalid.reason, "completed");
  assert.match(invalid.text, /management/);
  assert.match(invalid.text, /"isError":true/);
  assert.equal(await readFile(join(cwd, "answer"), "utf8"), "hello\n");
}

async function interrupt() {
  let count = 0;
  const late = createAssistantMessageEventStream();
  const started = Promise.withResolvers<void>();
  await using host = await openLocalHost(
    {},
    {
      getModel: () => faux.getModel(),
      streamSimple: (model, context, request) => {
        count++;
        if (count <= 2) {
          started.resolve();
          return count === 1 ? late : createAssistantMessageEventStream();
        }
        if (count === 3) {
          throw new Error("offline");
        }
        return models.streamSimple(model, context, request);
      },
    },
  );
  const agent = await host.createSession(options);
  const controller = new AbortController();
  const events: Array<RunEvent> = [];
  const first = agent.run("stop me", {
    signal: controller.signal,
    onEvent(event) {
      events.push(event);
    },
  });
  await started.promise;
  await assert.rejects(agent.run("other"), /already active/);
  agent.steer("discard this steering message");
  controller.abort();
  assert.throws(() => agent.steer("too late"), /No active run/);
  const failed = await first;
  assert.equal(failed.reason, "aborted");
  const immediate = await agent.run("do not start", { timeoutMs: 0 });
  assert.equal(immediate.reason, "timeout");
  assert.equal(immediate.requests, 0);
  const timeout = await agent.run("too slow", { timeoutMs: 100 });
  assert.equal(timeout.reason, "timeout");
  assert.equal((await agent.getRequests(timeout.runId))[0]?.stopReason, "aborted");
  assert.equal((await agent.getRun(timeout.runId))?.reason, "timeout");
  const offline = await agent.run("try");
  assert.equal(offline.reason, "provider_error");
  assert.match(offline.error, /offline/);
  assert.equal((await agent.getRequests(offline.runId))[0]?.stopReason, "error");
  const cancelled = await agent.run("ignore", { signal: AbortSignal.abort() });
  assert.equal(cancelled.reason, "aborted");
  assert.equal(cancelled.requests, 0);
  faux.setResponses([
    ({ messages }) => {
      assert.ok(!messages.some((message) => message.content === "discard this steering message"));
      return reply("recovered");
    },
  ]);
  assert.equal((await agent.run("next")).reason, "completed");
  const message = reply("too late");
  late.push({ type: "text_delta", contentIndex: 0, delta: "too late", partial: message });
  await setImmediate();
  assert.ok(!events.some((event) => event.type === "text_delta"));
  late.push({ type: "done", message, reason: "stop" });
  await setImmediate();
  assert.equal(agent.cacheStats().requests, 1);
  assert.equal(events.at(-1)?.type, "run_end");
  assert.equal((await agent.getRequests(failed.runId))[0]?.stopReason, "aborted");
  await agent.close();
  await assert.rejects(agent.run("after close"), /closed/i);
}

async function progress() {
  await using host = await openLocalHost({}, models);
  await using agent = await host.createSession(options);
  const started = Promise.withResolvers<void>();
  const run = agent.run("stop waiting", {
    onEvent() {
      started.resolve();
      return new Promise<never>(() => {});
    },
  });
  await started.promise;
  agent.abort();
  const stopped = await run;
  assert.equal(stopped.reason, "aborted");
  assert.equal(stopped.requests, 0);
  const text = { type: "text" as const, text: "original" };
  let seen: Array<unknown> = [];
  faux.setResponses([
    ({ messages }) => {
      seen = messages.map((m) => m.content);
      return reply("ok");
    },
    ({ messages }) => {
      seen = messages.map((m) => m.content);
      return reply("done");
    },
  ]);
  const next = agent.run([text]);
  text.text = "changed";
  assert.equal((await next).reason, "completed");
  assert.equal(seen.at(-1), "original");
  const parts = [text, { type: "text" as const, text: "part two" }];
  const last = agent.run(parts);
  text.text = "changed again";
  assert.equal((await last).reason, "completed");
  assert.deepEqual(seen.at(-1), [
    { type: "text", text: "changed" },
    { type: "text", text: "part two" },
  ]);
}

async function shutdown(cwd: string) {
  const entered = Promise.withResolvers<void>();
  let request = 0;
  let providerSignal: AbortSignal | undefined;
  const host = await openLocalHost(
    {},
    {
      getModel: () => faux.getModel(),
      streamSimple: (model, context, settings) => {
        if (++request === 1) {
          return models.streamSimple(model, context, settings);
        }
        providerSignal = settings?.signal;
        entered.resolve();
        return createAssistantMessageEventStream();
      },
    },
  );
  const agent = await host.createSession({ ...options, cwd });
  const code =
    'const p=await bash("echo $$ > pid; printf ready; read line", {stdin:{type:"interactive"}}); await p.content.reader().read(); return p.id';
  faux.setResponses([reply(fauxToolCall("exec", { code }), { stopReason: "toolUse" })]);
  const run = agent.run("keep stdin open");
  await entered.promise;
  const pid = Number(await readFile(join(cwd, "pid"), "utf8"));
  assert.ok(pid > 1 && Number.isSafeInteger(pid));
  assert.ok(process.kill(pid, 0));
  const closing = host.close();
  await agent[Symbol.asyncDispose]();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await closing;
  assert.equal((await run).reason, "aborted");
  assert.ok(providerSignal?.aborted);
}

const cwd = await mkdtemp(join(tmpdir(), "waykr-run-"));
try {
  await independent();
  await scored(cwd);
  await interrupt();
  await progress();
  await shutdown(cwd);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
console.log(process.versions.bun ? "bun" : "node");
