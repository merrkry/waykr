import { Schema } from "effect";

// Only these tables and JSON-compatible SQL values are exposed to executions.
export const tables = [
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
export const parameters = Schema.Array(value);
export const request = Schema.Struct({
  path: Schema.String,
  sql: Schema.String,
  params: parameters,
});
export const rowsOrError = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.String, Schema.Array(Schema.Record(Schema.String, value))]),
  ),
);
