import assert from "node:assert/strict";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import { Effect, FileSystem } from "effect";
import { openSessionStore } from "#agent/session/store.js";
import { runScenario, testHarness } from "./setup.js";

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* fs.makeTempDirectoryScoped()) + "/history.db";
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
    "pragma data_version",
    "attach ':memory:' as other",
    "select * from sqlite_master",
    "select * from allocator",
    "select * from session_catalog",
    "select * from prompt_keys",
    "select * from runs",
    "select * from requests",
    "select 1;delete from sessions",
  ]) {
    assert.match(
      String(yield* Effect.flip(store.query(sql))),
      /authorized|prohibited|one statement/i,
    );
  }
  // Verify the messages view and events_fts index across string, block-array,
  // fork notice and live appended events, and check pooled worker reuse.
  assert.deepEqual(
    yield* store.query(
      "SELECT sequence, role, text FROM messages WHERE session_id = ? AND sequence IN (2, 4, 6) ORDER BY sequence",
      [child],
    ),
    [
      { sequence: 2, role: "user", text: "first" },
      { sequence: 4, role: "assistant", text: "done" },
      { sequence: 6, role: "user", text: "branch" },
    ],
  );
  const ftsHits = yield* store.query(
    "SELECT session_id, sequence, role, snippet(events_fts, 3, '[', ']', '...', 8) AS excerpt FROM events_fts WHERE events_fts MATCH ? ORDER BY session_id, sequence",
    ["branch"],
  );
  assert.deepEqual(ftsHits, [
    { session_id: child, sequence: 6, role: "user", excerpt: "[branch]" },
  ]);
  yield* fork.append({
    role: "user",
    timestamp: 10,
    content: [{ type: "text", text: "searchable block payload" }],
  });
  const liveHits = yield* store.query(
    "SELECT sequence, text FROM events_fts WHERE session_id = ? AND events_fts MATCH ?",
    [child, "searchable"],
  );
  assert.deepEqual(liveHits, [{ sequence: 7, text: "searchable block payload" }]);
  // Repeated warm queries reuse the pooled reader and see newly appended rows.
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(
      yield* store.query("SELECT count(*) AS n FROM messages WHERE session_id = ?", [child]),
      [{ n: 7 }],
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
  // Existing pre-FTS databases backfill cleanly when opened.
  const legacyPath = (yield* fs.makeTempDirectoryScoped()) + "/legacy.db";
  const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
  {
    using db = new DatabaseSync(legacyPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, forked_from TEXT, fork_sequence INTEGER) STRICT;
      CREATE TABLE events (session_id TEXT NOT NULL, sequence INTEGER NOT NULL, timestamp INTEGER NOT NULL, role TEXT NOT NULL, message TEXT NOT NULL CHECK(json_valid(message)), PRIMARY KEY(session_id, sequence)) STRICT;
      INSERT INTO sessions VALUES ('00000000-0000-4000-8000-000000000001', 1, NULL, NULL);
      INSERT INTO events VALUES ('00000000-0000-4000-8000-000000000001', 1, 10, 'user', '{"role":"user","content":"legacy backfill needle","timestamp":10}');
    `);
  }
  const legacy = yield* openSessionStore(legacyPath);
  assert.deepEqual(
    yield* legacy.query("SELECT sequence, text FROM events_fts WHERE events_fts MATCH ?", [
      "needle",
    ]),
    [{ sequence: 1, text: "legacy backfill needle" }],
  );
  const nested = yield* store.open(yield* store.fork(child, 4));
  assert.deepEqual(nested.context.entries.slice(0, 2), fork.context.entries.slice(0, 2));
});
await runScenario(scenario);
