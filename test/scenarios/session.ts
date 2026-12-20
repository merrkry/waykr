import assert from "node:assert/strict";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import { Effect, FileSystem } from "effect";
import { openSessionStore } from "../../src/session/store.js";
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
    "attach ':memory:' as other",
    "select * from sqlite_master",
    "select * from allocator",
    "select * from session_catalog",
    "select * from prompt_keys",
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
