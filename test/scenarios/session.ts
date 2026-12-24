import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import { Effect, FileSystem } from "effect";
import { openSessionStore } from "#agent/session/store.js";
import { runScenario, testHarness } from "./setup.js";

const blocks = Effect.gen(function* () {
  const faux = fauxProvider({ api: "openai-responses" });
  const models = createModels();
  models.setProvider(faux.provider);
  const h = yield* testHarness({ models, model: faux.getModel() });
  const prompt = [
    { type: "text" as const, text: "read", textSignature: "private input" },
    { type: "image" as const, mimeType: "image/png", data: "AQID" },
  ];
  const call = {
    ...fauxToolCall("exec", { code: "return 7" }, { id: "c" }),
    namespace: "private namespace",
  };
  const text = { type: "text" as const, text: "working", textSignature: "private phase" };
  faux.setResponses([
    {
      ...reply([fauxThinking("private thinking"), text, call], { stopReason: "toolUse" }),
      providerThinkingLevel: "private effort",
    },
    reply("done"),
  ]);
  assert.equal((yield* Effect.promise(() => h.run(prompt))).reason, "completed");
  const child = yield* h.store.fork(h.sessionId);
  for (const id of [h.sessionId, child]) {
    const { context } = yield* h.store.open(id);
    assert.deepEqual(context.entries[0]?.message.content, prompt);
    const assistant = context.entries[1]?.message;
    assert.ok(assistant?.role === "assistant");
    assert.equal(assistant.providerThinkingLevel, "private effort");
    assert.deepEqual(assistant.content, [text, call]);
  }
  const visible = yield* h.store.query(
    `SELECT e.*, b.* FROM events e JOIN blocks b USING (session_id,sequence)
    WHERE session_id=? AND sequence BETWEEN 2 AND 3 ORDER BY sequence,block_index`,
    [child],
  );
  assert.doesNotMatch(
    JSON.stringify(visible),
    /private|textSignature|namespace|providerThinkingLevel/,
  );
  assert.deepEqual(
    visible.map((b) => [b.sequence, b.block_index, b.type]),
    [
      [2, 0, "text"],
      [2, 1, "image"],
      [3, 0, "text"],
      [3, 1, "toolCall"],
    ],
  );
  assert.equal(visible[0]?.text, "read");
  assert.equal(visible[1]?.data, "AQID");
  assert.equal(visible[1]?.mime_type, "image/png");
  assert.equal(visible[2]?.text, "working");
  assert.equal(visible[3]?.arguments, JSON.stringify(call.arguments));
  assert.deepEqual(
    yield* h.store.query(
      `SELECT b.tool_call_id, b.tool_name, r.is_error
    FROM blocks b JOIN events r ON r.session_id=b.session_id AND r.sequence=b.sequence+1
    AND r.tool_call_id=b.tool_call_id WHERE b.session_id=?`,
      [child],
    ),
    [{ tool_call_id: "c", tool_name: "exec", is_error: 0 }],
  );
});

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* fs.makeTempDirectoryScoped()) + "/history.db";
  const old = path + ".old";
  {
    using db = new DatabaseSync(old);
    db.exec("CREATE TABLE events(message TEXT); INSERT INTO events VALUES ('retained')");
  }
  assert.match(
    String(yield* Effect.flip(Effect.scoped(openSessionStore(old)))),
    /new data directory/,
  );
  {
    using db = new DatabaseSync(old, { readOnly: true });
    assert.equal(db.prepare("SELECT message FROM events").get()?.message, "retained");
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 0);
  }
  yield* blocks;
  const { parent, child } = yield* Effect.scoped(
    Effect.gen(function* () {
      const store = yield* openSessionStore(path);
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const h = yield* testHarness({ store, models, model: faux.getModel() });
      assert.match(String(yield* Effect.flip(store.fork(h.sessionId))), /completed agent turn/i);
      const job = yield* h.runtime.evaluate({ code: 'notify("notice")' });
      yield* h.runtime.result(job);
      faux.setResponses([reply("done"), reply("partial", { stopReason: "length" })]);
      const first = yield* Effect.promise(() => h.run("first"));
      assert.equal(first.reason, "completed");
      const partial = yield* Effect.promise(() => h.run("later"));
      assert.equal(partial.reason, "length");
      assert.match(String(yield* Effect.flip(store.fork(h.sessionId))), /completed agent turn/i);
      const child = yield* store.fork(h.sessionId, first.throughSequence);
      const session = yield* store.open(h.sessionId);
      yield* session.append({ role: "user", timestamp: 7, content: "after fork" });
      const conflict = yield* Effect.promise(() => h.run("do not merge two continuations"));
      assert.equal(conflict.reason, "storage_error");
      assert.equal(conflict.requests, 0);
      assert.equal((yield* store.runs.get(conflict.runId))?.reason, "storage_error");
      assert.match(String(yield* Effect.flip(store.fork(session.id, 99))), /sequence/i);
      assert.match(String(yield* Effect.flip(store.open("missing"))), /unknown session/i);
      return { parent: session.id, child };
    }),
  );
  const store = yield* openSessionStore(path);
  const reopened = yield* store.open(parent);
  const fork = yield* store.open(child);
  assert.notEqual(fork.id, parent);
  assert.equal(fork.context.entries.length, 3);
  assert.equal(fork.context.entries[0]?.message.content, "first");
  const notice = fork.context.entries[2]?.message;
  assert.equal(notice?.role, "system");
  assert.ok(getSystemMessageText(notice).includes(parent));
  assert.match(getSystemMessageText(notice), /through sequence 4\b/);
  assert.deepEqual(
    reopened.context.entries
      .filter((entry) => entry.message.role === "user")
      .map((entry) => entry.message.content),
    ["first", "later", "after fork"],
  );
  const stale = yield* store.open(child);
  yield* fork.append({ role: "user", timestamp: 8, content: "branch" });
  const conflict = yield* Effect.flip(
    stale.append({ role: "user", timestamp: 9, content: "conflict" }),
  );
  assert.equal(conflict._tag, "SqlError");
  const query = "select sequence, role from events where session_id = ? order by sequence";
  assert.deepEqual(yield* store.query(query, [child]), [
    { sequence: 1, role: "system" },
    { sequence: 2, role: "user" },
    { sequence: 3, role: "notice" },
    { sequence: 4, role: "assistant" },
    { sequence: 5, role: "system" },
    { sequence: 6, role: "user" },
  ]);
  assert.deepEqual(yield* store.query("select count(*) as n from sessions"), [{ n: 2 }]);
  for (const sql of [
    "delete from events",
    "pragma user_version=1",
    "attach ':memory:' as other",
    "select * from sqlite_master",
    "select * from allocator",
    "select * from session_catalog",
    "select * from prompt_keys",
    "select * from event_replay",
    "select reason from runs",
    "select * from requests",
    "select * from diagnostics",
    "select count(*) from turn_ends",
    "select 1;delete from sessions",
  ]) {
    assert.match(
      String(yield* Effect.flip(store.query(sql))),
      /authorized|prohibited|one statement/i,
    );
  }
  const loop = "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n) SELECT max(i) FROM n";
  const [timeout, count] = yield* Effect.all(
    [
      Effect.flip(store.query(loop)),
      store.query("SELECT count(*) AS n FROM sessions, json_each('[1,2]')"),
    ],
    { concurrency: 2 },
  );
  assert.deepEqual(count, [{ n: 4 }]);
  assert.equal(timeout._tag, "TimeoutError");
  assert.match(String(yield* Effect.flip(store.query("select printf('%1100000s','')"))), /limit/i);
  assert.deepEqual(
    yield* store.query("select count(*) as n from events where session_id=?", [parent]),
    [{ n: 7 }],
  );
  const nested = yield* store.open(yield* store.fork(child, 4));
  assert.deepEqual(nested.context.entries.slice(0, 2), fork.context.entries.slice(0, 2));
});
await runScenario(scenario);
