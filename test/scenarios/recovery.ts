import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  contentText,
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { platform } from "@waykr/agent/platform";
import { makeLocalAgent } from "#agent/agent.js";
import { openLocalHost } from "#agent/host.js";
import { openSessionStore } from "#agent/session/store.js";
import { session as acpSession } from "#waykr/acp/session.js";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";

const root = process.argv[2]!;
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const key = { idempotencyKey: "append" };
const calls = ["a", "b"].map((id) =>
  fauxToolCall(
    "exec",
    { code: `const p = await bash("echo ${id} >> marker"); return await p.result()`, waitMs: 3000 },
    { id },
  ),
);

async function collect<A>(stream: AsyncIterable<A>) {
  const values = [];
  for await (const item of stream) {
    values.push(item);
  }
  return values;
}

function crash() {
  process.kill(process.pid, "SIGKILL");
}

const write = Effect.fnUntraced(function* (point: string) {
  const store = yield* openSessionStore(join(root, "history.db"));
  const { session } = yield* store.acquire(undefined, root);
  // Stop between actual SQLite commits, after both commands have returned.
  const append = session.append;
  session.append = Effect.fnUntraced(function* (message, following) {
    if (message.role === "toolResult" && point === "none") {
      crash();
    }
    const sequence = yield* append(message, following);
    if (
      (point === "partial" && message.role === "toolResult") ||
      (point === "results" && message.role === "toolResult" && message.toolCallId === "b") ||
      (point === "reply" && message.role === "assistant" && message.stopReason === "stop")
    ) {
      crash();
    }
    return sequence;
  });
  const agent = yield* makeLocalAgent({ store, session, models, model, cwd: root });
  faux.setResponses([reply(calls, { stopReason: "toolUse" }), reply("finished")]);
  const receipt = yield* Effect.promise(() =>
    agent.submit("append once", {
      ...key,
      onEvent(event) {
        if (event.type === "user_message") {
          console.log(session.id, event.runId, event.messageId);
        }
        if (point === "committed" && event.type === "run_end") {
          crash();
        }
      },
    }),
  );
  yield* Effect.promise(() => receipt.completion!);
});

async function recover(point: string, saved: number) {
  const cwd = join(root, point);
  await mkdir(cwd);
  const child = spawnSync(
    process.versions.bun ? "node" : "bun",
    [import.meta.filename, cwd, point],
    {
      encoding: "utf8",
      timeout: 6000,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const [id, runId, messageId] = child.stdout.trim().split(" ");
  assert.ok(id && runId && messageId);
  const file = join(cwd, "history.db");
  const marker = async () =>
    (await readFile(join(cwd, "marker"), "utf8")).trim().split("\n").sort();
  assert.deepEqual(await marker(), ["a", "b"]);
  const committed = point === "committed";
  // A different runtime can refresh the system prompt on resume.
  const cutoff = 3 + saved + Number(point === "reply" || committed);
  await using host = await openLocalHost({ dataDir: cwd }, models);
  await using agent = await host.resumeSession(id, { model });
  const stored = await agent.getRun(runId);
  assert.ok(stored);
  assert.equal(stored.reason, committed ? "completed" : "interrupted");
  assert.equal("endedAt" in stored, committed);
  assert.equal("usage" in stored, committed);
  assert.deepEqual(await agent.submit("retry", key), { runId, messageId });
  assert.equal(await agent.currentRunId(), undefined);
  assert.equal((await agent.getRequests(runId)).length, point === "reply" || committed ? 2 : 1);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* openSessionStore(file);
        if (committed) {
          yield* store.fork(id, cutoff);
        } else {
          assert.match(String(yield* Effect.flip(store.fork(id, cutoff))), /completed agent turn/i);
        }
      }),
    ).pipe(Effect.provide(platform)),
  );
  const transcript = await collect(agent.transcript());
  const ends = transcript.filter((e) => e.type === "tool_end" || e.type === "tool_interrupted");
  assert.deepEqual(
    ends,
    [0, 1].map((i) =>
      i < saved
        ? { type: "tool_end", id: "3:" + i, isError: false }
        : { type: "tool_interrupted", id: "3:" + i },
    ),
  );
  const updates: Array<SessionUpdate> = [];
  await acpSession(agent, async (update) => {
    updates.push(update);
  }).resume(true);
  assert.deepEqual(
    updates.flatMap((u) => (u.sessionUpdate === "tool_call_update" ? [u.status] : [])),
    [
      "in_progress",
      "in_progress",
      saved > 0 ? "completed" : "cancelled",
      saved === 2 ? "completed" : "cancelled",
    ],
  );
  let messages: Array<Message> = [];
  faux.setResponses([
    (ctx) => {
      messages = ctx.messages.slice();
      return reply("continued");
    },
  ]);
  assert.equal((await agent.run("continue")).reason, "completed");
  const results = messages.filter((m) => m.role === "toolResult");
  assert.deepEqual(
    results.map((m) => m.toolCallId),
    ["a", "b"],
  );
  for (const [i, m] of results.entries()) {
    assert.equal(m.isError, i >= saved);
    assert.match(contentText(m.content), i >= saved ? /may have taken effect/ : /exitCode/);
  }
  assert.deepEqual(await marker(), ["a", "b"]);
  await agent.close();
  await using reopened = await host.resumeSession(id, { model });
  assert.deepEqual((await collect(reopened.transcript())).slice(0, transcript.length), transcript);
  if (point === "partial") {
    let summary = "";
    faux.setResponses([
      reply([], { stopReason: "error", errorMessage: "prompt is too long" }),
      (ctx) => {
        summary = contentText(ctx.messages.at(-1)!.content);
        return reply("One command result is unknown.");
      },
      reply("done"),
    ]);
    assert.equal((await reopened.run("summarize")).reason, "completed");
    assert.match(summary, /b error .*may have taken effect/);
  }
  using db = new DatabaseSync(file);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM events WHERE session_id=? AND role='toolResult'").get(id)
      ?.n,
    saved,
  );
}

async function failedWrite() {
  const cwd = join(root, "failure");
  await mkdir(cwd);
  await using host = await openLocalHost({ dataDir: cwd }, models);
  await using agent = await host.createSession({ model, cwd });
  using db = new DatabaseSync(join(cwd, "history.db"));
  db.exec(`CREATE TRIGGER reject_result BEFORE INSERT ON events
    WHEN NEW.role = 'toolResult' AND NEW.tool_call_id = 'b'
    BEGIN SELECT raise(ABORT, 'reject'); END`);
  let snapshot: ReturnType<typeof agent.transcript> | undefined;
  let messages: Array<Message> = [];
  faux.setResponses([
    reply(calls, { stopReason: "toolUse" }),
    (ctx) => {
      messages = ctx.messages;
      return reply("done");
    },
  ]);
  const result = await agent.run("append", {
    onEvent(event) {
      if (event.type === "tool_start") {
        snapshot ??= agent.transcript();
      }
    },
  });
  assert.equal(result.reason, "storage_error");
  assert.ok(snapshot);
  assert.deepEqual(
    (await collect(snapshot)).map((e) => e.type),
    ["user_message", "tool_start", "tool_start"],
  );
  assert.deepEqual((await collect(agent.transcript())).at(-1), {
    type: "tool_interrupted",
    id: "3:1",
  });
  assert.equal((await agent.run("continue")).reason, "completed");
  assert.deepEqual(
    messages.filter((m) => m.role === "toolResult").map((m) => [m.toolCallId, m.isError]),
    [
      ["a", false],
      ["b", true],
    ],
  );

  db.exec(`CREATE TRIGGER reject_request BEFORE INSERT ON requests
    BEGIN SELECT raise(ABORT, 'connection lost'); END`);
  faux.setResponses([reply([], { stopReason: "error", errorMessage: "overloaded" })]);
  const unrecorded = await agent.run("request write fails");
  assert.equal(unrecorded.reason, "storage_error");
  assert.equal(unrecorded.requests, 1);
  assert.equal(unrecorded.retries, 0);
}

if (process.argv[3]) {
  await Effect.runPromise(Effect.scoped(write(process.argv[3])).pipe(Effect.provide(platform)));
} else {
  await failedWrite();
  await recover("none", 0);
  await recover("partial", 1);
  await recover("results", 2);
  await recover("reply", 2);
  await recover("committed", 2);
  console.log(process.versions.bun ? "bun" : "node");
}
