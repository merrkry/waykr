import type { UserMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SessionError } from "@waykr/client/contract";
import { Effect, FileSystem, Path, Schema, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Reactivity } from "effect/reactivity";
import { standalone } from "../application.js";
import { asInputError, invalid } from "../input.js";
import { makeCatalog } from "./catalog.js";
import { rowsOrError, tables } from "./history.js";
import type { parameters } from "./history.js";
import { claimSession } from "./owner.js";
import { makeRunStore } from "./runs.js";
import { decodeMessage, encodeMessage, forkNotice, interruptBatch, project } from "./messages.js";
import type { SessionContext, SessionEvent } from "./messages.js";
import { transcript } from "./transcript.js";

const isSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));

const makeReader = Effect.fnUntraced(function* (path: string) {
  const spawn = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pool = yield* Semaphore.make(2);
  const script = standalone
    ? "--waykr-history-reader"
    : fileURLToPath(new URL("./query.js", import.meta.url));
  const read = Effect.fnUntraced(function* (sql: string, params: typeof parameters.Type) {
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
  return (sql: string, params: typeof parameters.Type = []) =>
    Effect.scoped(read(sql, params)).pipe(Effect.timeout("3 seconds"), pool.withPermits(1));
});

export const openSessionStore = Effect.fn("openSessionStore")(function* (filename?: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const path =
    filename === undefined
      ? paths.join(yield* fs.makeTempDirectoryScoped(), "history.db")
      : paths.resolve(filename);
  // Closing a second descriptor for an existing database can release another
  // SQLite connection's POSIX locks in this process.
  yield* Effect.scoped(fs.open(path, { flag: "wx", mode: 0o600 })).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
  );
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
  const runs = yield* makeRunStore(sql);
  // User message IDs are decimal event sequences within the session. Keys belong
  // to the submitting session and are never copied to a fork or sent to a model.
  yield* sql`CREATE TABLE IF NOT EXISTS prompt_keys (
    session_id TEXT NOT NULL, key TEXT NOT NULL, sequence INTEGER NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id), PRIMARY KEY(session_id,key),
    FOREIGN KEY(session_id,sequence) REFERENCES events(session_id,sequence)
  ) STRICT`;
  const catalog = yield* makeCatalog(sql);
  const query = yield* makeReader(path);
  const latest = Effect.fnUntraced(function* (id: string) {
    const [row] = yield* sql<{ sequence: number }>`
      SELECT coalesce((SELECT max(sequence) FROM events WHERE session_id = ${id}), 0) AS sequence
      FROM sessions WHERE id = ${id}
    `;
    if (!row) {
      return yield* new SessionError({ code: "notFound" });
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
        yield* catalog.fork(source, id, now);
        yield* insert(id, sequence + 1, forkNotice(source, sequence, now));
        return id;
      }),
    );

  const load = (id: string, create: boolean) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if (create) {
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
            interruptBatch(context);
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
          return next;
        });
        const appendPrompt = Effect.fnUntraced(function* (
          message: UserMessage,
          runId: string,
          key?: string,
        ) {
          if (key === undefined) {
            yield* append(message);
          } else {
            const next = sequence + 1;
            yield* sql.withTransaction(
              Effect.andThen(
                insert(id, next, message),
                sql`INSERT INTO prompt_keys VALUES (${id},${JSON.stringify(key)},${next},${runId})`,
              ),
            );
            project(context, ++sequence, message);
          }
          return String(sequence);
        });
        const findPrompt = Effect.fnUntraced(function* (key: string) {
          const [row] = yield* sql<{ messageId: string; runId: string }>`
            SELECT CAST(sequence AS TEXT) AS messageId, run_id AS runId
            FROM prompt_keys WHERE session_id = ${id} AND key = ${JSON.stringify(key)}
          `;
          return row && { messageId: row.messageId, runId: row.runId };
        });
        return {
          id,
          context,
          append,
          appendPrompt,
          findPrompt,
          transcript: () =>
            Stream.toAsyncIterable(transcript(sql, id, sequence, context.pending?.sequence)),
          get sequence() {
            return sequence;
          },
          generation: allocated.generation,
        };
      }),
    );
  const owners = paths.join(paths.dirname(yield* fs.realPath(path)), "owners");
  const claim = Effect.fnUntraced(function* (id: string) {
    yield* fs.makeDirectory(owners, { recursive: true, mode: 0o700 });
    yield* claimSession(paths.join(owners, id));
  });
  const acquire = Effect.fn("acquireSession")(function* (existing?: string, directory?: string) {
    const id = existing ?? randomUUID();
    if (existing !== undefined) {
      if (!isSessionId(id)) {
        return yield* new SessionError({ code: "notFound" });
      }
      // Never create a lock file for an unknown session.
      yield* latest(id);
      // A concurrent resume can change the stored directory.
      yield* claim(id);
    }
    const requested =
      directory ?? (existing === undefined ? undefined : yield* catalog.directory(id));
    if (requested === "") {
      return yield* invalid("Expected a working directory");
    }
    const cwd = paths.resolve(requested ?? ".");
    if ((yield* fs.stat(cwd)).type !== "Directory") {
      return yield* invalid("Expected a working directory: " + cwd);
    }
    if (existing === undefined) {
      yield* claim(id);
    } else {
      yield* runs.interruptAbandoned(id);
    }
    return { session: yield* load(id, existing === undefined), cwd };
  });
  const open = (existing?: string) => load(existing ?? randomUUID(), existing === undefined);
  return { query, open, acquire, fork, runs, catalog };
});
export type SessionStore = Effect.Success<ReturnType<typeof openSessionStore>>;
export type Session = Effect.Success<ReturnType<SessionStore["open"]>>;
