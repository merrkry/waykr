import type { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, Path, Schema } from "effect";
import { SessionError } from "./error.js";
import { invalid } from "../input.js";

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  /** Milliseconds since the Unix epoch. */
  updatedAt: number;
}

export interface ListSessionsOptions {
  /** Match this directory exactly, excluding its descendants. */
  cwd?: string;
  /** Use the previous page's nextCursor with the same filter. */
  cursor?: string;
  /** Page size, from 1 through 100. Defaults to 50. */
  limit?: number;
}

const decodeCursor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Tuple([Schema.Int, Schema.String.check(Schema.isUUID(4))])),
);

// Only publish sessions after successful setup. The execution history reader
// has no access to the working directories in this table.
export const makeCatalog = Effect.fnUntraced(function* (sql: SqliteClient.SqliteClient) {
  const path = yield* Path.Path;
  yield* sql`CREATE TABLE IF NOT EXISTS session_catalog (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    cwd TEXT NOT NULL, updated_at INTEGER NOT NULL
  ) STRICT`;
  yield* sql`CREATE INDEX IF NOT EXISTS session_activity ON session_catalog(updated_at,session_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS directory_activity ON session_catalog(cwd,updated_at,session_id)`;
  // Use local time so a provider timestamp cannot pin a session to the top.
  // Refreshing the system prompt on resume is not conversation activity.
  yield* sql`CREATE TRIGGER IF NOT EXISTS record_activity AFTER INSERT ON events
    WHEN NEW.role != 'system'
    BEGIN
      UPDATE session_catalog SET updated_at = max(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE session_id = NEW.session_id;
    END`;

  return {
    register: (id: string, cwd: string) => sql`
      INSERT INTO session_catalog VALUES (${id},${cwd},${Date.now()})
      ON CONFLICT(session_id) DO UPDATE SET cwd = excluded.cwd WHERE cwd != excluded.cwd
    `,
    fork: (source: string, id: string, now: number) => sql`
      INSERT INTO session_catalog SELECT ${id},cwd,${now} FROM session_catalog WHERE session_id = ${source}
    `,
    directory: Effect.fnUntraced(function* (id: string) {
      const [row] = yield* sql<{
        cwd: string;
      }>`SELECT cwd FROM session_catalog WHERE session_id = ${id}`;
      return row?.cwd;
    }),
    list: Effect.fn("listSessions")(function* ({ cwd, cursor, limit = 50 }: ListSessionsOptions) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return yield* invalid("Expected a session page size from 1 through 100");
      }
      if (cwd === "") {
        return yield* invalid("Expected a working directory");
      }
      const conditions = [];
      if (cwd !== undefined) {
        conditions.push(sql`cwd = ${path.resolve(cwd)}`);
      }
      if (cursor !== undefined) {
        const [timestamp, id] = yield* decodeCursor(cursor).pipe(
          Effect.mapError(() => new SessionError({ code: "invalidCursor" })),
        );
        conditions.push(sql`(updated_at, session_id) < (${timestamp}, ${id})`);
      }
      const rows = yield* sql<SessionInfo>`
        SELECT session_id AS sessionId, cwd, updated_at AS updatedAt FROM session_catalog
        WHERE ${sql.and(conditions)}
        ORDER BY updated_at DESC, session_id DESC LIMIT ${limit + 1}
      `;
      const sessions = rows.slice(0, limit);
      const last = sessions.at(-1);
      return {
        sessions,
        ...(last &&
          rows.length > limit && { nextCursor: JSON.stringify([last.updatedAt, last.sessionId]) }),
      };
    }),
  };
});
