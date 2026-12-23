import { Schema } from "effect";

// Keep the SQL authorizer and model-facing documentation on the same allowlist.
export const history = {
  sessions: `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
    forked_from TEXT REFERENCES sessions(id), fork_sequence INTEGER
  ) STRICT`,
  events: `CREATE TABLE IF NOT EXISTS events (
    session_id TEXT NOT NULL REFERENCES sessions(id), sequence INTEGER NOT NULL,
    timestamp INTEGER NOT NULL, role TEXT NOT NULL
      CHECK(role IN ('system','user','assistant','toolResult','notice','compaction')),
    content TEXT NOT NULL CHECK(json_type(content) = 'array'),
    is_string INTEGER NOT NULL CHECK(is_string IN (0,1)),
    api TEXT, provider TEXT, model TEXT, stop_reason TEXT,
    tool_call_id TEXT, tool_name TEXT, is_error INTEGER,
    from_sequence INTEGER, through_sequence INTEGER,
    sections TEXT, tools_added TEXT, tools_removed TEXT,
    PRIMARY KEY(session_id,sequence)
  ) STRICT`,
  blocks: `CREATE VIEW IF NOT EXISTS blocks AS
    SELECT e.session_id, e.sequence, b.key AS block_index,
      b.value ->> 'type' AS type, b.value ->> 'text' AS text,
      b.value ->> 'mimeType' AS mime_type, b.value ->> 'data' AS data,
      b.value ->> 'id' AS tool_call_id, b.value ->> 'name' AS tool_name,
      b.value -> 'arguments' AS arguments
    FROM events e, json_each(e.content) b`,
};
export const historySchema = `-- All sessions in this store. Forks include the source through fork_sequence.
-- Order by sequence within a session (starts at 1). Times are Unix ms, 0 if unspecified.
-- JOIN blocks USING (session_id, sequence). Order by block_index (starts at 0).
-- content is a JSON array, even for plain strings (is_string=1, one text block).
-- Blocks: text, image (base64 data), toolCall (JSON arguments). Empty arrays have no blocks.
-- Assistant events have api/provider/model/stop_reason. Tool results carry tool_call_id,
-- tool_name and is_error (0/1). Call IDs may repeat across turns.
-- Compaction text summarizes [from_sequence, through_sequence]. Originals remain queryable.
-- System sections are a JSON object of named updates. tools_added/tools_removed are JSON arrays.
${Object.values(history).join(";\n")};`;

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
