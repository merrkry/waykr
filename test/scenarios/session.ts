import assert from "node:assert/strict";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { Effect, FileSystem } from "effect";
import { platform } from "../../src/platform.js";
import { openSessionStore } from "../../src/session/store.js";

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* fs.makeTempDirectoryScoped()) + "/history.db";
  const { parent, child } = yield* Effect.scoped(
    Effect.gen(function* () {
      const store = yield* openSessionStore(path);
      const session = yield* store.open();
      yield* session.append({ role: "user", timestamp: 1, content: "first" });
      yield* session.append({ role: "user", timestamp: 2, content: "notice" }, true);
      yield* session.append({ role: "user", timestamp: 3, content: "later" });
      const child = yield* store.fork(session.id, 2);
      yield* session.append({ role: "user", timestamp: 4, content: "after fork" });
      assert.match(String(yield* Effect.flip(store.fork(session.id, 99))), /sequence/i);
      assert.match(String(yield* Effect.flip(store.open("missing"))), /unknown session/i);
      return { parent: session.id, child };
    }),
  );
  const store = yield* openSessionStore(path);
  const reopened = yield* store.open(parent);
  const fork = yield* store.open(child);
  assert.notEqual(fork.id, parent);
  assert.equal(fork.context.entries.length, 2);
  assert.equal(fork.context.entries[0]?.message.content, "first");
  const notice = fork.context.entries[1]?.message;
  assert.equal(notice?.role, "system");
  assert.ok(getSystemMessageText(notice).includes(parent));
  assert.match(getSystemMessageText(notice), /through sequence 2\b/);
  assert.deepEqual(
    reopened.context.entries.map((entry) => entry.message.content),
    ["first", "later", "after fork"],
  );
  const stale = yield* store.open(child);
  yield* fork.append({ role: "user", timestamp: 8, content: "branch" });
  const conflict = yield* Effect.flip(
    stale.append({ role: "user", timestamp: 9, content: "conflict" }),
  );
  assert.equal(conflict._tag, "SqlError");
  const query =
    "select sequence, json_extract(message, '$.content') as body, transient from events where session_id = ? order by sequence";
  assert.deepEqual(yield* store.query(query, [child]), [
    { sequence: 1, body: "first", transient: 0 },
    { sequence: 2, body: "notice", transient: 1 },
    { sequence: 3, body: notice.content, transient: 0 },
    { sequence: 4, body: "branch", transient: 0 },
  ]);
  assert.deepEqual(yield* store.query("select count(*) as n from sessions"), [{ n: 2 }]);
  for (const sql of [
    "delete from events",
    "pragma user_version=1",
    "attach ':memory:' as other",
    "select * from sqlite_master",
    "select * from allocator",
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
    [{ n: 4 }],
  );
});
await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
