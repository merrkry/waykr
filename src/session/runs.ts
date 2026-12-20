import type { SqliteClient } from "@effect/sql-sqlite-node";
import type { RequestRecord, RunRecord, RunStart } from "@waykr/client/contract";
import { Effect } from "effect";
import { invalid } from "../input.js";

// The SQL reader exposed to executions only permits sessions and events.
// Diagnostics carry no response text, provider error bodies or credentials.
export const makeRunStore = Effect.fnUntraced(function* (sql: SqliteClient.SqliteClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    record TEXT NOT NULL CHECK(json_valid(record))
  ) STRICT`;
  yield* sql`CREATE INDEX IF NOT EXISTS running_sessions ON runs(session_id)
    WHERE json_extract(record, '$.reason') = 'running'`;
  yield* sql`CREATE TABLE IF NOT EXISTS requests (
    run_id TEXT NOT NULL REFERENCES runs(id), request_index INTEGER NOT NULL,
    record TEXT NOT NULL CHECK(json_valid(record)), PRIMARY KEY(run_id,request_index)
  ) STRICT`;

  const decodeRun: (json: string) => RunRecord = JSON.parse;
  const decodeRequest: (json: string) => RequestRecord = JSON.parse;
  return {
    // Recovery cannot reconstruct final usage or know when work stopped.
    interruptAbandoned: (sessionId: string) => sql`
      UPDATE runs SET record = json_set(record, '$.reason', 'interrupted')
      WHERE session_id = ${sessionId} AND json_extract(record, '$.reason') = 'running'
    `,
    start: (run: RunStart) =>
      sql`INSERT INTO runs VALUES (${run.runId},${run.sessionId},${JSON.stringify({ ...run, reason: "running" })})`,
    finish: (run: RunRecord) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE runs SET record=${JSON.stringify(run)} WHERE id=${run.runId}`;
          if (run.reason === "completed") {
            yield* sql`INSERT INTO turn_ends VALUES (${run.sessionId}, ${run.throughSequence})`;
          }
        }),
      ),
    record: (request: RequestRecord) =>
      sql`INSERT INTO requests VALUES (${request.runId},${request.index},${JSON.stringify(request)})`,
    get: Effect.fnUntraced(function* (id: string) {
      const [row] = yield* sql<{ record: string }>`SELECT record FROM runs WHERE id=${id}`;
      return row && decodeRun(row.record);
    }),
    requests: Effect.fnUntraced(function* (id: string, after = 0, limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(after) || after < 0) {
        return yield* invalid("Invalid request page");
      }
      const rows = yield* sql<{
        record: string;
      }>`SELECT record FROM requests WHERE run_id=${id} AND request_index > ${after} ORDER BY request_index LIMIT ${limit}`;
      return rows.map((row) => decodeRequest(row.record));
    }),
  };
});
