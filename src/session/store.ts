import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, FileSystem, Path, Schema, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Reactivity } from "effect/reactivity";
import { asInputError, invalid } from "../execution/history.js";
import { makeRunStore } from "./runs.js";
import { decodeMessage, encodeMessage, forkNotice, project } from "./messages.js";
import type { SessionContext, SessionEvent } from "./messages.js";

const tables = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
    forked_from TEXT REFERENCES sessions(id), fork_sequence INTEGER
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS events (
    session_id TEXT NOT NULL REFERENCES sessions(id), sequence INTEGER NOT NULL,
    timestamp INTEGER NOT NULL, role TEXT NOT NULL,
    message TEXT NOT NULL CHECK(json_valid(message)), PRIMARY KEY(session_id,sequence)
  ) STRICT`,
];
export const historySchema = tables.join(";\n");

const value = Schema.Union([Schema.Null, Schema.String, Schema.Finite]);
const rowsOrError = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.String, Schema.Array(Schema.Record(Schema.String, value))]),
  ),
);
const makeReader = Effect.fnUntraced(function* (path: string) {
  const spawn = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pool = yield* Semaphore.make(2);
  const script = fileURLToPath(new URL("./query.js", import.meta.url));
  const read = Effect.fnUntraced(function* (
    sql: string,
    params: ReadonlyArray<string | number | null>,
  ) {
    const input = JSON.stringify({ path, sql, params });
    const child = yield* spawn.spawn(
      ChildProcess.make(process.execPath, [script], {
        stdin: Stream.make(new TextEncoder().encode(input)),
        stderr: "inherit",
        forceKillAfter: "100 millis",
      }),
    );
    const response = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
    if ((yield* child.exitCode) !== 0) {
      return yield* invalid("History reader exited unexpectedly");
    }
    const rows = yield* rowsOrError(response);
    if (typeof rows === "string") {
      return yield* invalid(rows);
    }
    return rows;
  });
  return (sql: string, params: ReadonlyArray<string | number | null> = []) =>
    Effect.scoped(read(sql, params)).pipe(Effect.timeout("3 seconds"), pool.withPermits(1));
});

export const openSessionStore = Effect.fn("openSessionStore")(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* Path.Path).resolve(filename);
  yield* Effect.scoped(fs.open(path, { flag: "a", mode: 0o600 }));
  const sql = yield* SqliteClient.make({ filename: path, busyTimeout: "100 millis" }).pipe(
    Effect.provide(Reactivity.layer),
  );
  for (const table of tables) {
    yield* sql.unsafe(table);
  }
  // Turn boundaries follow inherited history. Run diagnostics stay with the source.
  yield* sql`CREATE TABLE IF NOT EXISTS turn_ends (
    session_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    PRIMARY KEY(session_id,sequence),
    FOREIGN KEY(session_id,sequence) REFERENCES events(session_id,sequence)
  ) STRICT`;
  // One disjoint range of execution IDs for each supervisor attached to this store.
  yield* sql`CREATE TABLE IF NOT EXISTS allocator (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL) STRICT`;
  yield* sql`INSERT OR IGNORE INTO allocator VALUES (1,0)`;
  const query = yield* makeReader(path);
  const latest = Effect.fnUntraced(function* (id: string) {
    const [row] = yield* sql<{ sequence: number }>`
      SELECT coalesce((SELECT max(sequence) FROM events WHERE session_id = ${id}), 0) AS sequence
      FROM sessions WHERE id = ${id}
    `;
    if (!row) {
      return yield* invalid("Unknown session");
    }
    return row.sequence;
  });
  const insert = (id: string, sequence: number, message: SessionEvent) => sql`
    INSERT INTO events (session_id, sequence, timestamp, role, message)
    VALUES (${id}, ${sequence}, ${message.timestamp}, ${message.role}, ${encodeMessage(message)})
  `;
  const fork = (source: string, through?: number) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const end = yield* latest(source);
        const sequence = through ?? end;
        if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > end) {
          return yield* invalid("Invalid fork sequence");
        }
        const [boundary] = yield* sql`
          SELECT 1 FROM turn_ends WHERE session_id = ${source} AND sequence = ${sequence}
        `;
        if (!boundary) {
          return yield* invalid("Fork requires the end of a completed agent turn");
        }
        const id = randomUUID();
        const now = Date.now();
        yield* sql`INSERT INTO sessions VALUES (${id},${now},${source},${sequence})`;
        yield* sql`
          INSERT INTO events SELECT ${id}, sequence, timestamp, role, message
          FROM events WHERE session_id = ${source} AND sequence <= ${sequence}
        `;
        yield* sql`
          INSERT INTO turn_ends SELECT ${id}, sequence FROM turn_ends
          WHERE session_id = ${source} AND sequence <= ${sequence}
        `;
        yield* insert(id, sequence + 1, forkNotice(source, sequence, now));
        return id;
      }),
    );

  const open = (existing?: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const id = existing ?? randomUUID();
        if (existing === undefined) {
          yield* sql`INSERT INTO sessions VALUES (${id},${Date.now()},NULL,NULL)`;
        }
        let sequence = yield* latest(id);
        // Only load the current window. A fork may have copied the covered
        // messages without the later event that summarized them.
        const rows = yield* sql<{ sequence: number; message: string }>`
          WITH latest AS (
            SELECT sequence, json_extract(message, '$.throughSequence') AS cutoff
            FROM events WHERE session_id = ${id} AND role = 'compaction'
            ORDER BY sequence DESC LIMIT 1
          )
          SELECT sequence, message FROM events WHERE session_id = ${id} AND role != 'notice' AND (
            (sequence > coalesce((SELECT cutoff FROM latest), 0) AND role != 'compaction')
            OR sequence = (SELECT sequence FROM latest)
            OR sequence = (
              SELECT sequence FROM events WHERE session_id = ${id} AND role = 'system'
                AND json_type(message, '$.toolsAdded') = 'array'
              ORDER BY sequence DESC LIMIT 1
            )
          ) ORDER BY sequence
        `;
        const context: SessionContext = { entries: [] };
        yield* Effect.try({
          try: () => {
            for (const row of rows) {
              project(context, row.sequence, decodeMessage(row.message));
            }
          },
          catch: asInputError,
        });
        const [allocated] = yield* sql<{ generation: number }>`
          UPDATE allocator SET generation = generation + 1 WHERE id = 1
          RETURNING generation - 1 AS generation
        `;
        if (!allocated) {
          return yield* invalid("Missing supervisor allocator");
        }
        // A competing writer cannot silently merge a different continuation.
        const append = Effect.fnUntraced(function* (
          message: SessionEvent,
          following?: SessionEvent,
        ) {
          const next = sequence + 1;
          const write = insert(id, next, message);
          // Commit a compaction and its refreshed prompt together before updating memory.
          if (following) {
            yield* sql.withTransaction(Effect.andThen(write, insert(id, next + 1, following)));
          } else {
            yield* write;
          }
          project(context, ++sequence, message);
          if (following) {
            project(context, ++sequence, following);
          }
        });
        return {
          id,
          context,
          append,
          get sequence() {
            return sequence;
          },
          generation: allocated.generation,
        };
      }),
    );
  return { query, open, fork, runs: yield* makeRunStore(sql) };
});
export type SessionStore = Effect.Success<ReturnType<typeof openSessionStore>>;
