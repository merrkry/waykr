import type { UserMessage } from "@earendil-works/pi-ai";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SessionError } from "@waykr/client/contract";
import type { RequestRecord, RunRecord } from "@waykr/client/contract";
import { Effect, FileSystem, Path, Schema, Semaphore, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { asInputError, invalid } from "../input.js";
import { makeCatalog } from "./catalog.js";
import { historyIndexes, rowsOrError, tables } from "./history.js";
import type { parameters } from "./history.js";
import { claimSession } from "./owner.js";
import { makeRunStore } from "./runs.js";
import { decodeMessage, encodeMessage, forkNotice, interruptBatch, project } from "./messages.js";
import type { SessionContext, SessionEvent } from "./messages.js";
import { transcript } from "./transcript.js";

export interface SessionExport {
  readonly version: 1;
  readonly exportedAt: number;
  readonly session: {
    readonly id: string;
    readonly createdAt: number;
    readonly forkedFrom: string | null;
    readonly forkSequence: number | null;
    readonly cwd: string | null;
    readonly updatedAt: number | null;
  };
  readonly events: ReadonlyArray<{
    readonly sequence: number;
    readonly timestamp: number;
    readonly role: string;
    readonly message: SessionEvent;
  }>;
  readonly runs: ReadonlyArray<RunRecord>;
  readonly requests: ReadonlyArray<RequestRecord>;
}

const isSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));

interface ReaderWorker {
  readonly send: (payload: string) => Promise<string>;
  readonly dispose: () => Promise<void>;
  readonly alive: () => boolean;
}

const makeReader = Effect.fnUntraced(function* (path: string) {
  const pool = yield* Semaphore.make(2);
  const script = fileURLToPath(new URL("./query.js", import.meta.url));
  const idle: Array<ReaderWorker> = [];
  const active = new Set<ReaderWorker>();
  let closed = false;

  function launch(): ReaderWorker {
    const child = spawn(process.execPath, [script, path], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let exited = false;
    let buffer = "";
    let pending: PromiseWithResolvers<string> | undefined;
    const done = Promise.withResolvers<void>();

    function fail(message: string) {
      if (pending) {
        const current = pending;
        pending = undefined;
        current.reject(invalid(message));
      }
    }

    child.stdin.on("error", () => {
      fail("History reader exited unexpectedly");
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline >= 0 && pending) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const current = pending;
        pending = undefined;
        current.resolve(line);
      }
    });
    child.once("error", () => {
      exited = true;
      fail("History reader failed to start");
      done.resolve();
    });
    child.once("exit", () => {
      exited = true;
      const index = idle.indexOf(worker);
      if (index >= 0) {
        idle.splice(index, 1);
      }
      fail("History reader exited unexpectedly");
      done.resolve();
    });

    const worker: ReaderWorker = {
      alive: () => !exited,
      send(payload) {
        if (exited || closed) {
          return Promise.reject(invalid("History reader closed"));
        }
        pending = Promise.withResolvers<string>();
        const promise = pending.promise;
        child.stdin.write(payload + "\n", (error) => {
          if (error) {
            fail("History reader exited unexpectedly");
          }
        });
        return promise;
      },
      dispose() {
        if (!exited) {
          exited = true;
          fail("History reader closed");
          child.stdin.end();
          child.kill("SIGKILL");
        }
        return done.promise;
      },
    };
    return worker;
  }

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      const workers = [...idle.splice(0), ...active];
      active.clear();
      await Promise.all(workers.map((worker) => worker.dispose()));
    }),
  );

  const read = Effect.fnUntraced(function* (sql: string, params: typeof parameters.Type) {
    if (closed) {
      return yield* invalid("History store closed");
    }
    let reusable = false;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Effect.acquireRelease(
          Effect.sync(() => {
            let candidate = idle.pop();
            while (candidate && !candidate.alive()) {
              candidate = idle.pop();
            }
            const acquired = candidate ?? launch();
            active.add(acquired);
            return acquired;
          }),
          (worker) => {
            active.delete(worker);
            if (reusable && worker.alive() && !closed && idle.length < 2) {
              idle.push(worker);
              return Effect.void;
            }
            return Effect.promise(() => worker.dispose());
          },
        );
        const input = JSON.stringify({ sql, params });
        const response = yield* Effect.tryPromise({
          try: () => worker.send(input),
          catch: asInputError,
        }).pipe(Effect.timeout("3 seconds"));
        const rows = yield* rowsOrError(response);
        reusable = true;
        if (typeof rows === "string") {
          return yield* invalid(rows);
        }
        return rows;
      }),
    );
  });

  return (sql: string, params: typeof parameters.Type = []) =>
    pool.withPermits(1)(read(sql, params));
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
  const sql = yield* SqliteClient.make({ filename: path, busyTimeout: "1000 millis" }).pipe(
    Effect.provide(Reactivity.layer),
  );
  // Allow concurrent non-blocking history reads alongside live session writes.
  yield* sql.unsafe("PRAGMA journal_mode = WAL");
  for (const table of tables) {
    yield* sql.unsafe(table);
  }
  for (const statement of historyIndexes) {
    yield* sql.unsafe(statement);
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
        if (!isSessionId(source)) {
          return yield* new SessionError({ code: "notFound" });
        }
        if (through !== undefined && (!Number.isSafeInteger(through) || through < 0)) {
          return yield* Effect.fail(new RangeError("Invalid fork sequence"));
        }
        const end = yield* latest(source);
        let sequence = through ?? end;
        if (sequence > end) {
          return yield* Effect.fail(new RangeError("Invalid fork sequence"));
        }
        // Reopening a completed session can append a refreshed system prompt
        // without starting a new turn. Allow a default fork at that last turn end.
        if (through === undefined) {
          const [lastTurn] = yield* sql<{ sequence: number | null }>`
            SELECT max(sequence) AS sequence FROM turn_ends WHERE session_id = ${source}
          `;
          if (lastTurn && lastTurn.sequence !== null && lastTurn.sequence < end) {
            const [activity] = yield* sql`
              SELECT 1 FROM events
              WHERE session_id = ${source} AND sequence > ${lastTurn.sequence} AND role != 'system'
              LIMIT 1
            `;
            if (!activity) {
              sequence = lastTurn.sequence;
            }
          }
        }
        const [boundary] = yield* sql`
          SELECT 1 FROM turn_ends WHERE session_id = ${source} AND sequence = ${sequence}
        `;
        if (!boundary) {
          return yield* new SessionError({ code: "invalidForkPoint" });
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

  const allocateGeneration = Effect.fnUntraced(function* () {
    const [allocated] = yield* sql<{ generation: number }>`
      UPDATE allocator SET generation = generation + 1 WHERE id = 1
      RETURNING generation - 1 AS generation
    `;
    if (!allocated) {
      return yield* invalid("Missing supervisor allocator");
    }
    return allocated.generation;
  });

  const load = (id: string, create: boolean) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if (create) {
          yield* sql`INSERT INTO sessions VALUES (${id},${Date.now()},NULL,NULL)`;
        }
        let sequence = yield* latest(id);
        // Only load the current window after the latest compaction or handoff.
        // A fork may have copied covered messages without a later replacement.
        const rows = yield* sql<{ sequence: number; message: string }>`
          WITH boundary AS (
            SELECT sequence, role, json_extract(message, '$.throughSequence') AS cutoff
            FROM events WHERE session_id = ${id} AND role IN ('compaction', 'handoff')
            ORDER BY sequence DESC LIMIT 1
          )
          SELECT sequence, message FROM events WHERE session_id = ${id} AND role != 'notice' AND (
            (sequence > coalesce((SELECT cutoff FROM boundary), 0) AND role NOT IN ('compaction', 'handoff'))
            OR sequence = (SELECT sequence FROM boundary)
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
        const generation = yield* allocateGeneration();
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
          generation,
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
  const exportSession = (id: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if (!isSessionId(id)) {
          return yield* new SessionError({ code: "notFound" });
        }
        const [meta] = yield* sql<{
          id: string;
          created_at: number;
          forked_from: string | null;
          fork_sequence: number | null;
          cwd: string | null;
          updated_at: number | null;
        }>`
          SELECT s.id, s.created_at, s.forked_from, s.fork_sequence, c.cwd, c.updated_at
          FROM sessions s
          LEFT JOIN session_catalog c ON c.session_id = s.id
          WHERE s.id = ${id}
        `;
        if (!meta) {
          return yield* new SessionError({ code: "notFound" });
        }
        const eventRows = yield* sql<{
          sequence: number;
          timestamp: number;
          role: string;
          message: string;
        }>`
          SELECT sequence, timestamp, role, message
          FROM events WHERE session_id = ${id} ORDER BY sequence
        `;
        const runRows = yield* sql<{ record: string }>`
          SELECT record FROM runs WHERE session_id = ${id}
          ORDER BY json_extract(record, '$.startedAt'), id
        `;
        const requestRows = yield* sql<{ record: string }>`
          SELECT r.record FROM requests r
          JOIN runs u ON u.id = r.run_id
          WHERE u.session_id = ${id}
          ORDER BY json_extract(u.record, '$.startedAt'), r.run_id, r.request_index
        `;
        const parseRun: (json: string) => RunRecord = JSON.parse;
        const parseRequest: (json: string) => RequestRecord = JSON.parse;
        return {
          version: 1 as const,
          exportedAt: Date.now(),
          session: {
            id: meta.id,
            createdAt: meta.created_at,
            forkedFrom: meta.forked_from,
            forkSequence: meta.fork_sequence,
            cwd: meta.cwd,
            updatedAt: meta.updated_at,
          },
          events: eventRows.map((row) => ({
            sequence: row.sequence,
            timestamp: row.timestamp,
            role: row.role,
            message: decodeMessage(row.message),
          })),
          runs: runRows.map((row) => parseRun(row.record)),
          requests: requestRows.map((row) => parseRequest(row.record)),
        } satisfies SessionExport;
      }),
    );

  const remove = Effect.fn("deleteSession")(function* (id: string) {
    if (!isSessionId(id)) {
      return yield* new SessionError({ code: "notFound" });
    }
    yield* latest(id);
    // Hold the session's exclusive lock while deleting so active or detached
    // sessions cannot be removed out from under their owner.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* claim(id);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* latest(id);
            yield* sql`
              UPDATE sessions SET forked_from = NULL, fork_sequence = NULL
              WHERE forked_from = ${id}
            `;
            yield* sql`
              DELETE FROM requests WHERE run_id IN (SELECT id FROM runs WHERE session_id = ${id})
            `;
            yield* sql`DELETE FROM prompt_keys WHERE session_id = ${id}`;
            yield* sql`DELETE FROM runs WHERE session_id = ${id}`;
            yield* sql`DELETE FROM turn_ends WHERE session_id = ${id}`;
            yield* sql`DELETE FROM events WHERE session_id = ${id}`;
            yield* sql`DELETE FROM session_catalog WHERE session_id = ${id}`;
            yield* sql`DELETE FROM sessions WHERE id = ${id}`;
          }),
        );
      }),
    );
  });

  const open = (existing?: string) => load(existing ?? randomUUID(), existing === undefined);
  return {
    query,
    open,
    acquire,
    fork,
    exportSession,
    remove,
    allocateGeneration,
    runs,
    catalog,
  };
});
export type SessionStore = Effect.Success<ReturnType<typeof openSessionStore>>;
export type Session = Effect.Success<ReturnType<SessionStore["open"]>>;
