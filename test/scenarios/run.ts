import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { openLocalHost } from "#agent/host.js";
import { openHost, SessionError } from "waykr";
import type { RunEvent, TranscriptEvent } from "waykr";

const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const options = { model: faux.getModel() };
const edit = fauxToolCall("exec", {
  code: 'return (await bash("echo hello >> answer")).observe()',
});

async function collect(history: AsyncIterable<TranscriptEvent>) {
  const events: Array<TranscriptEvent> = [];
  for await (const event of history) {
    events.push(event);
  }
  return events;
}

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
  const attempts = await Promise.allSettled([
    host.resumeSession(a.sessionId, settings),
    host.resumeSession(a.sessionId, settings),
  ]);
  const resumed = attempts.find((attempt) => attempt.status === "fulfilled")?.value;
  const failure: unknown = attempts.find((attempt) => attempt.status === "rejected")?.reason;
  assert.ok(resumed);
  assert.equal(resumed.sessionId, a.sessionId);
  assert.ok(failure instanceof SessionError);
  assert.equal(failure.code, "busy");
  await host.close();
  await assert.rejects(resumed.run("closed"), /closed/i);
  await assert.rejects(host.createSession(settings), /disposed/i);
}

async function pagedTranscript() {
  await using host = await openLocalHost({}, models);
  await using agent = await host.createSession({ ...options, systemPrompt: "private instruction" });
  const prompt = [{ type: "text" as const, text: "hello", textSignature: "private signature" }];
  const call = fauxToolCall("exec", { code: 'return "private tool output"' }, { id: "reused" });
  const bad = fauxToolCall("exec", { code: 123 });
  // The sixteenth visible row starts a batch whose observations land on the next page.
  faux.setResponses([
    ...Array.from({ length: 7 }, () => reply("ok")),
    reply([fauxThinking("private thinking"), call, bad], { stopReason: "toolUse" }),
    reply("batch done"),
    reply(call, { stopReason: "toolUse" }),
    reply("next"),
  ]);
  for (let i = 0; i < 7; i++) {
    assert.equal((await agent.run(prompt)).reason, "completed");
  }
  const ids: Array<string> = [];
  function onEvent(event: RunEvent) {
    if (event.type === "tool_start") {
      ids.push(event.id);
    }
  }
  assert.equal((await agent.run("batch", { onEvent })).reason, "completed");
  const snapshot = agent.transcript();
  assert.equal((await agent.run("again", { onEvent })).reason, "completed");
  assert.equal(new Set(ids).size, 3);
  const before = await collect(snapshot);
  const after = await collect(agent.transcript());
  assert.deepEqual(before, after.slice(0, before.length));
  assert.deepEqual(before.at(-1), {
    type: "agent_message",
    messageId: "agent:20",
    text: "batch done",
  });
  assert.doesNotMatch(JSON.stringify(after), /private|reused/);
  assert.deepEqual(
    after.filter((e) => e.type === "tool_end"),
    [
      { type: "tool_end", id: ids[0], isError: false },
      { type: "tool_end", id: ids[1], isError: true },
      { type: "tool_end", id: ids[2], isError: false },
    ],
  );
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
  assert.ok(events.some((e) => e.type === "text_delta" && e.messageId === "agent:6"));
  const history = [
    { type: "user_message", messageId: "2", content: "Append hello once." },
    { type: "tool_start", id: "3:0", name: "exec" },
    { type: "tool_end", id: "3:0", isError: false },
    { type: "compaction", id: "5" },
    { type: "agent_message", messageId: "agent:6", text: "done" },
  ];
  assert.deepEqual(await collect(agent.transcript()), history);
  assert.deepEqual(
    events.flatMap<TranscriptEvent>(({ sessionId: _session, runId: _run, ...event }) => {
      switch (event.type) {
        case "agent_message":
        case "user_message":
        case "tool_start":
        case "compaction":
          return [event];
        case "tool_end": {
          const { executionId: _execution, ...status } = event;
          return [status];
        }
        default:
          return [];
      }
    }),
    history,
  );
  assert.equal(await readFile(join(cwd, "answer"), "utf8"), "hello\n");
  await firstHost.close();

  await using host = await openLocalHost({ dataDir: cwd }, models);
  await using resumed = await host.resumeSession(result.sessionId, { ...options, cwd });
  const snapshot = resumed.transcript();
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
  {
    using db = new DatabaseSync(join(cwd, "history.db"), { readOnly: true });
    const rows = db
      .prepare(`
      SELECT r.session_id, r.reason, r.after_sequence, r.through_sequence, r.total_tokens AS total,
        q.request_index, q.purpose, q.stop_reason, q.error_message, q.started_at, q.ended_at, q.total_tokens,
        q.cache_read_tokens, q.total_cost
      FROM runs r JOIN requests q ON q.run_id=r.id WHERE r.id=? ORDER BY q.request_index
    `)
      .all(result.runId);
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      requests.map((q) => ({
        session_id: result.sessionId,
        reason: "completed",
        after_sequence: 1,
        through_sequence: 6,
        total: result.usage.totalTokens,
        request_index: q.index,
        purpose: q.purpose,
        stop_reason: q.stopReason,
        error_message: q.index === 2 ? "prompt is too long" : null,
        started_at: q.startedAt,
        ended_at: q.endedAt,
        total_tokens: q.usage?.totalTokens ?? null,
        cache_read_tokens: q.usage?.cacheRead ?? null,
        total_cost: q.usage?.cost.total ?? null,
      })),
    );
  }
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
  assert.deepEqual(await collect(snapshot), history);
  assert.deepEqual(await collect(resumed.transcript()), [
    ...history,
    { type: "user_message", messageId: "7", content: "try another edit" },
  ]);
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
    reply(
      fauxToolCall("exec", { code: 'return history.query("SELECT total_tokens FROM requests")' }),
      {
        stopReason: "toolUse",
      },
    ),
    ({ messages }) => reply(JSON.stringify(messages.at(-1)?.content)),
  ]);
  const denied = await replay.run("inspect diagnostics");
  assert.equal(denied.reason, "completed");
  assert.match(denied.text, /not authorized|prohibited/i);
  faux.setResponses([
    reply(fauxToolCall("exec", { ...edit.arguments, useReservedSlot: "false" }), {
      stopReason: "toolUse",
    }),
    ({ messages }) => reply(JSON.stringify(messages.at(-1))),
  ]);
  const invalid = await replay.run("Invalid tool arguments");
  assert.equal(invalid.reason, "completed");
  assert.match(invalid.text, /useReservedSlot/);
  assert.match(invalid.text, /"isError":true/);
  assert.equal(await readFile(join(cwd, "answer"), "utf8"), "hello\n");
}

async function interrupt(dataDir: string) {
  let count = 0;
  const late = createAssistantMessageEventStream();
  const started = Promise.withResolvers<void>();
  const partial = Promise.withResolvers<string>();
  await using host = await openLocalHost(
    { dataDir },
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
        if (count === 5) {
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "text_delta", contentIndex: 0, delta: "cut", partial: reply("cut") });
          stream.end();
          return stream;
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
      if (event.type === "text_delta") {
        partial.resolve(event.messageId);
      }
    },
  });
  await started.promise;
  late.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: reply("partial") });
  const abandoned = await partial.promise;
  await assert.rejects(agent.run("other"), /already active/);
  agent.steer("discard this steering message");
  controller.abort();
  assert.throws(() => agent.steer("too late"), /No active run/);
  const failed = await first;
  assert.equal(failed.reason, "aborted");
  const immediate = await agent.run("do not start", { timeoutMs: 0 });
  assert.equal(immediate.reason, "timeout");
  assert.equal(immediate.requests, 0);
  assert.deepEqual(await agent.getRun(immediate.runId), immediate);
  const timeout = await agent.run("too slow", { timeoutMs: 100 });
  assert.equal(timeout.reason, "timeout");
  assert.equal((await agent.getRequests(timeout.runId))[0]?.stopReason, "aborted");
  assert.equal((await agent.getRun(timeout.runId))?.reason, "timeout");
  const offline = await agent.run("try");
  assert.equal(offline.reason, "provider_error");
  assert.match(offline.error, /offline/);
  const [failedRequest] = await agent.getRequests(offline.runId);
  assert.equal(failedRequest?.stopReason, "error");
  assert.ok(!("usage" in failedRequest));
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
  const history = await collect(agent.transcript());
  assert.ok(history.some((event) => event.type === "user_message" && event.content === "too slow"));
  assert.ok(!history.some((event) => "messageId" in event && event.messageId === abandoned));
  const message = reply("too late");
  late.push({ type: "text_delta", contentIndex: 0, delta: "too late", partial: message });
  await setImmediate();
  assert.deepEqual(
    events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])),
    ["partial"],
  );
  late.push({ type: "done", message, reason: "stop" });
  await setImmediate();
  assert.equal(agent.cacheStats().requests, 1);
  assert.equal(events.at(-1)?.type, "run_end");
  assert.equal((await agent.getRequests(failed.runId))[0]?.stopReason, "aborted");
  const progress: Array<string> = [];
  const interrupted = await agent.run("end without a final event", {
    timeoutMs: 200,
    onEvent(event) {
      progress.push(event.type);
    },
  });
  assert.equal(interrupted.reason, "timeout");
  assert.equal(interrupted.requests, 1);
  assert.equal(interrupted.retries, 0);
  assert.deepEqual(progress.slice(-4), ["text_delta", "request_end", "text_reset", "run_end"]);
  await agent.close();
  await assert.rejects(agent.run("after close"), /closed/i);
  await host.close();
  using db = new DatabaseSync(join(dataDir, "history.db"), { readOnly: true });
  const error = db.prepare("SELECT error_message FROM requests WHERE run_id = ?");
  assert.equal(error.get(timeout.runId)?.error_message, null);
  assert.equal(error.get(offline.runId)?.error_message, "offline");
  assert.equal(
    error.get(interrupted.runId)?.error_message,
    "Provider stream ended without a final response",
  );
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
  await pagedTranscript();
  await scored(cwd);
  await interrupt(cwd);
  await progress();
  await shutdown(cwd);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
console.log(process.versions.bun ? "bun" : "node");
