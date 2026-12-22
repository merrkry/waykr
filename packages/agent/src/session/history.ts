import { Schema } from "effect";

// Only these tables, views and JSON-compatible SQL values are exposed to executions.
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

const messagesView = `CREATE VIEW IF NOT EXISTS messages AS
  SELECT
    session_id,
    sequence,
    timestamp,
    role,
    CASE
      WHEN role = 'compaction' THEN coalesce(json_extract(message, '$.summary'), '')
      WHEN role = 'handoff' THEN 'Handoff ' || coalesce(json_extract(message, '$.fromProvider'), '') || '/' || coalesce(json_extract(message, '$.fromModel'), '') || ' -> ' || coalesce(json_extract(message, '$.toProvider'), '') || '/' || coalesce(json_extract(message, '$.toModel'), '') || coalesce(' (' || json_extract(message, '$.reason') || ')', '')
      WHEN role = 'system' THEN trim(
        coalesce(json_extract(message, '$.content'), '') ||
        CASE WHEN json_type(message, '$.sections') = 'object' THEN
          char(10) || coalesce((
            SELECT group_concat(key || ': ' || value, char(10))
            FROM json_each(message, '$.sections')
          ), '')
        ELSE '' END,
        char(10)
      )
      WHEN json_type(message, '$.content') = 'text' THEN json_extract(message, '$.content')
      WHEN json_type(message, '$.content') = 'array' THEN coalesce((
        SELECT group_concat(
          CASE json_extract(value, '$.type')
            WHEN 'text' THEN json_extract(value, '$.text')
            WHEN 'toolCall' THEN json_extract(value, '$.name') || ' ' || coalesce(json_extract(value, '$.arguments'), '')
            WHEN 'image' THEN '[image ' || coalesce(json_extract(value, '$.mimeType'), '') || ']'
            ELSE ''
          END,
          char(10)
        ) FROM json_each(message, '$.content')
      ), '')
      ELSE ''
    END AS text,
    CASE WHEN role = 'toolResult' THEN json_extract(message, '$.toolName') END AS tool_name,
    CASE WHEN role = 'toolResult' THEN json_extract(message, '$.toolCallId') END AS tool_call_id,
    CASE WHEN role = 'toolResult' THEN json_extract(message, '$.isError') END AS is_error
  FROM events`;

const eventsFts = `CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  session_id UNINDEXED,
  sequence UNINDEXED,
  role UNINDEXED,
  text,
  tokenize='unicode61'
)`;

export const historyIndexes = [
  messagesView,
  eventsFts,
  `CREATE TRIGGER IF NOT EXISTS events_fts_ai AFTER INSERT ON events BEGIN
    INSERT INTO events_fts(rowid, session_id, sequence, role, text)
    SELECT NEW.rowid, m.session_id, m.sequence, m.role, m.text
    FROM messages m
    WHERE m.session_id = NEW.session_id AND m.sequence = NEW.sequence;
  END`,
  `CREATE TRIGGER IF NOT EXISTS events_fts_ad AFTER DELETE ON events BEGIN
    DELETE FROM events_fts WHERE rowid = OLD.rowid;
  END`,
  `INSERT INTO events_fts(rowid, session_id, sequence, role, text)
    SELECT e.rowid, m.session_id, m.sequence, m.role, m.text
    FROM events e
    JOIN messages m ON m.session_id = e.session_id AND m.sequence = e.sequence
    WHERE NOT EXISTS (SELECT 1 FROM events_fts f WHERE f.rowid = e.rowid)`,
];

const messageNotes = `-- Stored events.message JSON shapes by role:
--   user:       {role, timestamp, content: string | ({type:'text',text} | {type:'image',mimeType,data})[]}
--   assistant:  {role, timestamp, api, provider, model, stopReason, content: ({type:'text',text} | {type:'toolCall',id,name,arguments})[]}
--   toolResult: {role, timestamp, toolCallId, toolName, isError, content: ({type:'text',text} | {type:'image',mimeType,data})[]}
--   compaction: {role, timestamp, fromSequence, throughSequence, summary}
--   handoff:    {role, timestamp, throughSequence, fromProvider, fromModel, toProvider, toModel, supervisorTransferred, reason?}
--   notice:     {role, timestamp, content: string}
--   system:     {role, timestamp, content: string, sections?: Record<string,string>}
-- Examples:
--   SELECT sequence, role, text FROM messages WHERE session_id = ? AND sequence BETWEEN ? AND ? ORDER BY sequence;
--   SELECT session_id, sequence, role, snippet(events_fts, 3, '[', ']', '...', 16) AS excerpt
--     FROM events_fts WHERE events_fts MATCH ? ORDER BY bm25(events_fts) LIMIT 20;`;

export const historySchema =
  [...tables, messagesView, eventsFts].join(";\n") + ";\n" + messageNotes;

const value = Schema.Union([Schema.Null, Schema.String, Schema.Finite]);
export const parameters = Schema.Array(value);
export const queryRequest = Schema.Struct({
  sql: Schema.String,
  params: parameters,
});
export const rowsOrError = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.String, Schema.Array(Schema.Record(Schema.String, value))]),
  ),
);
