import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, SessionError } from "@waykr/client";
import type { DiagnosticRecord } from "waykr";
import type { RunEvent } from "@waykr/client";
import { limits, reattach } from "./reattach.js";
import { steering } from "./steering.js";

const cwd = process.argv[2]!;
const cli = fileURLToPath(import.meta.resolve("#waykr/cli.js"));
const preload = fileURLToPath(new URL("./acp-provider.js", import.meta.url));
const runtime = process.versions.bun ? "bun" : "node";
const socket = join(cwd, "waykr.sock");
const config = join(cwd, "config.jsonc");
if (process.argv[3] === "hold") {
  const client = await connect({ socket });
  const session = await client.createSession({
    cwd,
    onDisconnect: process.argv[4] === "detach" ? "detach" : "close",
  });
  const { runId } = await session.submit("block-here", {
    idempotencyKey: "before-disconnect",
    onEvent(event) {
      if (event.type === "user_message") {
        return new Promise<never>(() => {});
      }
    },
  });
  console.log(session.sessionId, runId);
  await new Promise<never>(() => {});
}

type Client = Awaited<ReturnType<typeof connect>>;
async function disconnect(client: Client, policy: "close" | "detach") {
  const child = spawn(process.execPath, [import.meta.filename, cwd, "hold", policy], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  const input = createInterface({ input: child.stdout });
  let ids;
  try {
    ids = (await input[Symbol.asyncIterator]().next()).value;
  } finally {
    input.close();
    child.kill("SIGKILL");
    await exit;
  }
  assert.ok(ids);
  const [id, runId] = ids.split(" ");
  assert.ok(id && runId);
  for (let attempt = 0; ; attempt++) {
    try {
      if (policy === "detach") {
        await using attached = await client.attachSession(id);
        assert.equal(await attached.currentRunId(), runId);
        assert.equal((await attached.getRun(runId))?.reason, "running");
        await attached.abort(runId);
        assert.equal((await attached.waitForRun(runId))?.reason, "aborted");
        return;
      }
      await using resumed = await client.resumeSession(id);
      assert.equal((await resumed.getRun(runId))?.reason, "aborted");
      const retry = await resumed.submit("do not replay", { idempotencyKey: "before-disconnect" });
      assert.equal(retry.runId, runId);
      assert.equal(retry.completion, undefined);
      return;
    } catch (error) {
      if (!(
        error instanceof SessionError &&
        error.code === (policy === "detach" ? "notFound" : "busy") &&
        attempt < 100
      )) {
        throw error;
      }
      await delay(10);
    }
  }
}

async function transfer(client: Client, other: Client) {
  await using owner = await client.createSession({ cwd });
  const id = owner.sessionId;
  const signal = new AbortController();
  const entered = Promise.withResolvers<void>();
  const first = await owner.submit("block-here", {
    signal: signal.signal,
    onEvent(event) {
      if (event.type === "user_message") {
        entered.resolve();
        return new Promise<never>(() => {});
      }
    },
  });
  await entered.promise;
  assert.ok(first.completion);
  const stopped = assert.rejects(first.completion, { code: "detached" });
  const waiting = assert.rejects(owner.waitForRun(first.runId), { code: "detached" });
  const key = { idempotencyKey: "queued" };
  const queued = assert.rejects(owner.submit("continue-here", key), { code: "detached" });
  await owner.detach();
  await Promise.all([stopped, waiting, queued]);
  await owner.close();
  signal.abort();
  await assert.rejects(owner.abort(), { code: "notFound" });
  await assert.rejects(client.resumeSession(id), { code: "busy" });
  await using next = await other.attachSession(id);
  await assert.rejects(client.attachSession(id), { code: "notFound" });
  assert.equal(await next.currentRunId(), first.runId);
  const finished = next.waitForRun(first.runId);
  await next.abort(first.runId);
  assert.equal((await finished)?.reason, "aborted");
  const duplicate = await next.submit("ignored", key);
  assert.equal((await next.waitForRun(duplicate.runId))?.reason, "completed");
  const inputs = [];
  for await (const event of next.transcript()) {
    if (event.type === "user_message") {
      inputs.push(event.content);
    }
  }
  assert.deepEqual(inputs, ["block-here", "continue-here"]);
  await next.detach();
  await using transient = await connect({ socket });
  await using retained = await transient.attachSession(id, { onDisconnect: "detach" });
  await using closing = await transient.createSession({ cwd });
  const cancelled = await closing.submit("block-here");
  const running = await retained.submit("finish on disconnect", {
    onEvent(event) {
      if (event.type === "user_message") {
        return new Promise<never>(() => {});
      }
    },
  });
  await transient.close();
  await using history = await client.resumeSession(closing.sessionId);
  assert.equal((await history.waitForRun(cancelled.runId))?.reason, "aborted");
  await using recovered = await client.attachSession(id);
  assert.equal((await recovered.waitForRun(running.runId))?.reason, "completed");
  assert.equal(await recovered.currentRunId(), undefined);
  await recovered.close();
  await using explicit = await client.resumeSession(id, { onDisconnect: "detach" });
  await explicit.close();
  await assert.rejects(other.attachSession(id), { code: "notFound" });
}

await chmod(cwd, 0o700);
await writeFile(
  config,
  JSON.stringify({ version: 1, model: { provider: "openai", id: "gpt-5.2" } }),
);
await writeFile(join(cwd, "AGENTS.md"), "local-instructions");

const server = spawn(
  runtime === "bun" ? "node" : "bun",
  [
    runtime === "bun" ? "--import" : "--preload",
    preload,
    cli,
    "server",
    "--socket",
    socket,
    "--data-dir",
    cwd,
    "--config",
    config,
  ],
  {
    cwd,
    stdio: ["ignore", "inherit", "pipe"],
    env: { ...process.env, OPENAI_API_KEY: "sk-placeholder" },
  },
);
const exited = once(server, "exit");
const lines = createInterface({ input: server.stderr });
const output = lines[Symbol.asyncIterator]();
const parseRecord: (text: string) => DiagnosticRecord = JSON.parse;
async function nextExecution() {
  for (;;) {
    const { value } = await output.next();
    assert.ok(value, "Server closed stderr before reporting execution");
    const record = parseRecord(value);
    if (record.type === "execution_start" || record.type === "execution_end") {
      assert.doesNotMatch(value, /private|sk-placeholder|bash|reattach-test|call_/);
      return record;
    }
  }
}

async function cacheWarning() {
  await using client = await connect({ socket });
  await using session = await client.createSession({ cwd });
  assert.equal((await session.run("private cache warm")).reason, "completed");
  const result = await session.run("private cache miss");
  assert.equal(result.reason, "completed");
  const { value } = await output.next();
  assert.ok(value);
  assert.doesNotMatch(value, /private|sk-placeholder|missing/);
  const event = parseRecord(value);
  assert.equal(event.type, "cache_miss");
  assert.equal(event.level, "warning");
  assert.equal(event.sessionId, session.sessionId);
  assert.equal(event.runId, result.runId);
  assert.equal(event.requestIndex, 1);
  assert.equal(event.phase, "append");
  assert.equal(event.expectedRead, 7680);
  assert.equal(event.cacheRead, 0);
}

async function betweenRuns() {
  await using first = await connect({ socket });
  const session = await first.createSession({ cwd, onDisconnect: "detach" });
  const events: Array<RunEvent> = [];
  const run = await session.run(
    `// @exec: {"waitMs":0}
    // reattach-test
    await (await bash("until test -f go; do sleep 0.02; done")).result()
    const child = await bash("printf private-output; exit 7",{label:"private-label"})
    return (await child.result()).exitCode`,
    {
      onEvent(event) {
        events.push(event);
      },
    },
  );
  assert.equal(run.reason, "completed");
  const tool = events.find((e) => e.type === "tool_start");
  assert.ok(tool);
  const root = await nextExecution();
  assert.equal(root.type, "execution_start");
  assert.equal(root.kind, "quickjs");
  const gate = await nextExecution();
  assert.equal(gate.kind, "process");
  await first.close();
  await writeFile(join(cwd, "go"), "");
  const released = await nextExecution();
  const child = await nextExecution();
  const done = await nextExecution();
  const end = await nextExecution();
  for (const event of [root, gate, released, child, done, end]) {
    assert.equal(event.sessionId, session.sessionId);
    assert.equal(event.runId, run.runId);
    assert.equal(event.toolCallId, tool.id);
    assert.equal(event.requestIndex, 1);
    assert.ok(event.timestamp >= run.startedAt);
    if (event.type === "execution_end") {
      assert.equal(event.status, "succeeded");
      assert.ok(event.durationMs >= 0);
    }
  }
  assert.equal(released.executionId, gate.executionId);
  assert.equal(child.type, "execution_start");
  assert.equal(child.parentId, root.executionId);
  assert.equal(child.kind, "process");
  assert.ok(child.timestamp >= run.endedAt);
  assert.equal(done.type, "execution_end");
  assert.equal(done.executionId, child.executionId);
  assert.equal(done.exitCode, 7);
  assert.equal(end.type, "execution_end");
  assert.equal(end.executionId, root.executionId);
  assert.equal(events.at(-1)?.type, "run_end");
  assert.doesNotMatch(JSON.stringify(events), /execution_start|execution_end/);
  await using next = await connect({ socket });
  await using attached = await next.attachSession(session.sessionId);
  assert.equal(await attached.currentRunId(), undefined);
  assert.equal((await attached.getRequests(run.runId)).length, 2);
  const transcript = [];
  for await (const event of attached.transcript()) {
    transcript.push(event.type);
  }
  assert.deepEqual(transcript, ["user_message", "tool_start", "tool_end", "agent_message"]);
  const reuse = await attached.run(`// @exec: {"waitMs":3000}
    return [await execution(${root.executionId}).result(),await (await lookup("private-label")).output.text()]`);
  assert.equal(reuse.reason, "completed");
  assert.match(reuse.text, /\[7,"private-output"\]/);
  assert.equal((await nextExecution()).runId, reuse.runId);
  assert.equal((await nextExecution()).runId, reuse.runId);

  const pending = await attached.run(`// @exec: {"waitMs":0}
    return (await bash("read line",{stdin:{type:"interactive"}})).result()`);
  const script = await nextExecution();
  const process = await nextExecution();
  assert.equal(script.runId, pending.runId);
  assert.equal(process.parentId, script.executionId);
  await attached.detach();
  return pending.runId;
}

let pending;
try {
  assert.match((await output.next()).value ?? "", /listening/);
  await cacheWarning();
  pending = await betweenRuns();
  await using client = await connect({ socket });
  await using other = await connect({ socket });
  await using transient = await connect({ socket });
  const owner = await transient.createSession({ cwd, limits, onDisconnect: "detach" });
  await reattach(
    owner,
    () => transient.close(),
    (id) => other.attachSession(id),
    (id) => other.resumeSession(id),
  );
  await transfer(client, other);
  await disconnect(other, "detach");
  await using a = await client.createSession({ cwd, discovery: { agentsMd: true } });
  await using b = await other.createSession({ cwd });
  const events: Array<RunEvent> = [];
  const result = await a.run("hello", {
    async onEvent(event) {
      await setImmediate();
      events.push(event);
    },
  });
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "found");
  assert.deepEqual(
    events.map((e) => e.type),
    [
      "run_start",
      "user_message",
      "request_start",
      "text_delta",
      "request_end",
      "agent_message",
      "run_end",
    ],
  );
  assert.ok(events.every((e) => e.sessionId === a.sessionId && e.runId === result.runId));
  const { text: _, ...record } = result;
  assert.deepEqual(await a.getRun(result.runId), record);
  assert.equal((await a.cacheStats()).requests, 1);
  assert.equal((await b.cacheStats()).requests, 0);
  const requests = await a.getRequests(result.runId);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.stopReason, "stop");
  assert.deepEqual(await a.getRequests(result.runId, 1), []);
  await assert.rejects(a.getRequests(result.runId, 0, 0), RangeError);
  assert.equal(await b.getRun(result.runId), undefined);
  assert.deepEqual(await b.getRequests(result.runId), []);
  await assert.rejects(a.steer("late"), { code: "noActiveRun" });
  await assert.rejects(a.submit("bad", { idempotencyKey: "" }), RangeError);
  assert.equal((await a.run("no request", { timeoutMs: 0 })).reason, "timeout");

  const stalled = await a.run("timeout", {
    timeoutMs: 100,
    onEvent: () => new Promise<never>(() => {}),
  });
  assert.equal(stalled.reason, "timeout");
  const stop = new AbortController();
  const stopped = await a.run("signal", {
    signal: stop.signal,
    onEvent(event) {
      if (event.type === "run_start") {
        stop.abort();
      }
    },
  });
  assert.equal(stopped.reason, "aborted");
  await using guided = await client.createSession({ cwd });
  const steered = await guided.run("guide", {
    async onEvent(event) {
      if (event.type === "user_message" && event.content === "guide") {
        await guided.steer("local-instructions");
      }
    },
  });
  assert.equal(steered.reason, "completed");
  assert.equal(steered.text, "found");

  await steering(guided);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const key = { idempotencyKey: "stable-key" };
  const submission = await a.submit("held", {
    ...key,
    onEvent(event) {
      if (event.type === "user_message") {
        entered.resolve();
        return release.promise;
      }
    },
  });
  await entered.promise;
  assert.ok(submission.completion);
  assert.equal((await a.getRun(submission.runId))?.reason, "running");
  assert.deepEqual(await a.getRequests(submission.runId), []);
  const receipt = { runId: submission.runId, messageId: submission.messageId };
  assert.deepEqual(await a.submit("ignored", key), receipt);
  await assert.rejects(a.run("busy"), { code: "runActive" });
  const cancel = new AbortController();
  const queued = a.submit("queued", { signal: cancel.signal });
  // Wait until the queued stream has started on the server.
  await a.abort("another-run");
  cancel.abort();
  await assert.rejects(queued, { name: "AbortError" });
  const followup = a.submit("next");
  await disconnect(other, "close");
  assert.equal((await a.getRun(submission.runId))?.reason, "running");
  const parallel = await b.run("other");
  assert.equal(parallel.reason, "completed");
  assert.equal(parallel.text, "missing");
  await a.abort(submission.runId);
  assert.equal((await submission.completion).reason, "aborted");
  const next = await followup;
  release.resolve();
  await a.abort(submission.runId);
  assert.equal((await next.completion)?.reason, "completed");

  const immediate = b.run("block-here", { timeoutMs: 500 });
  await b.abort();
  assert.equal((await immediate).reason, "aborted");

  const temporary = await client.createSession({ cwd });
  const finishing = temporary.run("block-here", { timeoutMs: 1000 });
  await temporary.close();
  assert.equal((await finishing).reason, "aborted");

  const dropping = await connect({ socket });
  const writing = await dropping.createSession({ cwd });
  const active = await writing.submit("block-here");
  await dropping.close();
  await using afterClose = await client.resumeSession(writing.sessionId);
  assert.equal((await afterClose.getRun(active.runId))?.reason, "aborted");

  const blocking = await b.submit("block-here");
  await b.abort();
  assert.equal((await blocking.completion)?.reason, "aborted");
  await b.close();
  await using resumed = await client.resumeSession(b.sessionId);
  let calls = 0;
  const continued = await resumed.run("continue-here", {
    onEvent() {
      calls++;
      throw new Error("detach callback");
    },
  });
  assert.equal(calls, 1);
  assert.equal(continued.reason, "completed");
  const failed = await resumed.run("fail-here");
  assert.equal(failed.reason, "provider_error");
  assert.doesNotMatch(JSON.stringify(failed), /private diagnostic|sk-placeholder/);
  await a.close();
  await using restored = await other.resumeSession(a.sessionId);
  assert.deepEqual(await restored.submit("ignored", key), receipt);
  assert.equal((await restored.getRun(submission.runId))?.reason, "aborted");
} finally {
  server.kill();
  await exited;
}
const cancelled = [];
for await (const line of output) {
  const event = parseRecord(line);
  if (event.type === "execution_end" && event.runId === pending) {
    assert.equal(event.status, "cancelled");
    cancelled.push(event.kind);
  }
}
assert.deepEqual(cancelled.sort(), ["process", "quickjs"]);
console.log(runtime);
