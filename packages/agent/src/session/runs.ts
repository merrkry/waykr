import type { SqliteClient } from "@effect/sql-sqlite-node";
import { RequestRecord, RunRecord } from "@waykr/client/contract";
import type { RunStart } from "@waykr/client/contract";
import { Effect, Record, Schema } from "effect";
import type { DiagnosticRecord } from "../diagnostics.js";
import { invalid } from "../input.js";

// Preserve the provider's nested usage and optional counters without copying
// them into a second set of independently writable fields.
const usageColumns = `
  usage TEXT CHECK(json_type(usage) = 'object'),
  input_tokens REAL AS (usage ->> 'input'),
  output_tokens REAL AS (usage ->> 'output'),
  cache_read_tokens REAL AS (usage ->> 'cacheRead'),
  cache_write_tokens REAL AS (usage ->> 'cacheWrite'),
  cache_write_1h_tokens REAL AS (usage ->> 'cacheWrite1h'),
  reasoning_tokens REAL AS (usage ->> 'reasoning'),
  image_output_tokens REAL AS (usage ->> 'imageOutput'),
  total_tokens REAL AS (usage ->> 'totalTokens'),
  total_cost REAL AS (usage ->> '$.cost.total')`;

function fields(row: Record<string, unknown>) {
  const { usage, ...rest } = row;
  return {
    ...Record.filter(rest, (value) => value !== null),
    ...(typeof usage === "string" && { usage: JSON.parse(usage) as unknown }),
  };
}
const decodeRun = Schema.decodeUnknownSync(RunRecord);
const decodeRequest = Schema.decodeUnknownSync(RequestRecord);

// Diagnostics stay with the original session, outside the history reader.
export const makeRunStore = Effect.fnUntraced(function* (sql: SqliteClient.SqliteClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    provider TEXT NOT NULL, model TEXT NOT NULL, started_at INTEGER NOT NULL,
    after_sequence INTEGER NOT NULL, timeout_ms INTEGER, reason TEXT NOT NULL,
    ended_at INTEGER, through_sequence INTEGER, requests INTEGER, retries INTEGER,
    tool_calls INTEGER, compactions INTEGER, ${sql.literal(usageColumns)}
  ) STRICT`;
  yield* sql`CREATE INDEX IF NOT EXISTS running_sessions ON runs(session_id) WHERE reason = 'running'`;
  yield* sql`CREATE TABLE IF NOT EXISTS requests (
    run_id TEXT NOT NULL REFERENCES runs(id), request_index INTEGER NOT NULL,
    purpose TEXT NOT NULL, attempt INTEGER NOT NULL,
    started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, stop_reason TEXT NOT NULL,
    response_model TEXT, http_responses INTEGER NOT NULL, last_http_status INTEGER, error_message TEXT,
    ${sql.literal(usageColumns)}, PRIMARY KEY(run_id,request_index)
  ) STRICT`;
  const [column] =
    yield* sql`SELECT 1 FROM pragma_table_info('requests') WHERE name = 'error_message'`;
  if (!column) {
    yield* sql`ALTER TABLE requests ADD COLUMN error_message TEXT`;
  }

  yield* sql`CREATE TABLE IF NOT EXISTS diagnostics (
    id INTEGER PRIMARY KEY, record TEXT NOT NULL,
    timestamp INTEGER AS (record ->> 'timestamp'), type TEXT AS (record ->> 'type'),
    session_id TEXT AS (record ->> 'sessionId'), run_id TEXT AS (record ->> 'runId'),
    request_index INTEGER AS (record ->> 'requestIndex')
  ) STRICT`;

  return {
    diagnostic: (record: DiagnosticRecord) =>
      sql`INSERT INTO diagnostics (record) VALUES (${JSON.stringify(record)})`,
    // Recovery cannot reconstruct final usage or know when work stopped.
    interruptAbandoned: (sessionId: string) => sql`
      UPDATE runs SET reason = 'interrupted'
      WHERE session_id = ${sessionId} AND reason = 'running'
    `,
    start: (run: RunStart) => sql`
      INSERT INTO runs (id, session_id, provider, model, started_at, after_sequence, timeout_ms, reason)
      VALUES (${run.runId}, ${run.sessionId}, ${run.provider}, ${run.model}, ${run.startedAt},
        ${run.afterSequence}, ${run.timeoutMs ?? null}, 'running')
    `,
    finish: (run: Extract<RunRecord, { endedAt: number }>) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE runs SET reason=${run.reason}, ended_at=${run.endedAt},
            through_sequence=${run.throughSequence}, requests=${run.requests}, retries=${run.retries},
            tool_calls=${run.toolCalls}, compactions=${run.compactions}, usage=${JSON.stringify(run.usage)}
            WHERE id=${run.runId}`;
          if (run.reason === "completed") {
            yield* sql`INSERT INTO turn_ends VALUES (${run.sessionId}, ${run.throughSequence})`;
          }
        }),
      ),
    record: (request: RequestRecord, errorMessage: string | undefined) =>
      sql`INSERT INTO requests ${sql.insert({
        run_id: request.runId,
        request_index: request.index,
        purpose: request.purpose,
        attempt: request.attempt,
        started_at: request.startedAt,
        ended_at: request.endedAt,
        stop_reason: request.stopReason,
        error_message: errorMessage ?? null,
        response_model: request.responseModel ?? null,
        http_responses: request.httpResponses,
        last_http_status: request.lastHttpStatus ?? null,
        usage: JSON.stringify(request.usage) ?? null,
      })}`,
    get: Effect.fnUntraced(function* (id: string) {
      const [row] = yield* sql`
        SELECT id AS runId, session_id AS sessionId, provider, model, started_at AS startedAt,
          after_sequence AS afterSequence, timeout_ms AS timeoutMs, reason, ended_at AS endedAt,
          through_sequence AS throughSequence, requests, retries, tool_calls AS toolCalls, compactions, usage
        FROM runs WHERE id=${id}
      `;
      return row && decodeRun(fields(row));
    }),
    requests: Effect.fnUntraced(function* (id: string, after = 0, limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(after) || after < 0) {
        return yield* invalid("Invalid request page");
      }
      const rows = yield* sql`
        SELECT run_id AS runId, request_index AS "index", purpose, attempt,
          started_at AS startedAt, ended_at AS endedAt, stop_reason AS stopReason,
          response_model AS responseModel, http_responses AS httpResponses, last_http_status AS lastHttpStatus, usage
        FROM requests WHERE run_id=${id} AND request_index > ${after} ORDER BY request_index LIMIT ${limit}
      `;
      return rows.map((row) => decodeRequest(fields(row)));
    }),
  };
});
