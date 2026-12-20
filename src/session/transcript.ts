import { contentText } from "@earendil-works/pi-ai";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, Option, Stream } from "effect";
import { decodeMessage } from "./messages.js";

/** Displayable history. A complete agent message replaces any earlier text deltas. */
export type TranscriptEvent =
  | { type: "user_message"; messageId: string; content: UserMessage["content"] }
  | { type: "agent_message"; messageId: string; text: string }
  | { type: "tool_start"; id: string; name: string }
  | {
      type: "tool_end";
      id: string;
      isError: boolean;
      /** Live only. Execution handles are local to the current supervisor. */
      executionId?: number;
    }
  | { type: "compaction"; id: string };

export function userMessage(messageId: string, input: UserMessage["content"]): TranscriptEvent {
  const content =
    typeof input === "string"
      ? input
      : input.map((block) =>
          block.type === "text"
            ? { type: block.type, text: block.text }
            : { type: block.type, data: block.data, mimeType: block.mimeType },
        );
  return { type: "user_message", messageId, content };
}

// A cancelled reply can stream text without consuming a history position.
// The next prompt may take that position, but its ID is always decimal.
export function agentMessageId(sequence: number) {
  return "agent:" + sequence;
}

// A provider can reuse its own call IDs between turns. Use the position in
// the committed reply for display, keeping provider IDs in model history.
export function toolId(sequence: number, index: number) {
  return sequence + ":" + index;
}

type Row =
  | { sequence: number; role: "user" | "assistant"; message: string }
  | { sequence: number; role: "toolResult"; failed: number }
  | { sequence: number; role: "compaction" };

const pageSize = 16;

export function transcript(sql: SqliteClient.SqliteClient, sessionId: string, through: number) {
  // A fixed upper bound makes this a snapshot without holding a transaction
  // while a client consumes it. Tool batches can cross a page boundary.
  return Stream.paginate({ after: 0, reply: 0 }, ({ after, reply }) =>
    Effect.gen(function* () {
      const rows = yield* sql<Row>`
        SELECT sequence, role,
          CASE WHEN role IN ('user', 'assistant') THEN message END AS message,
          CASE WHEN role = 'toolResult' THEN json_extract(message, '$.isError') END AS failed
        FROM events
        WHERE session_id = ${sessionId} AND sequence > ${after} AND sequence <= ${through}
          AND role IN ('user', 'assistant', 'toolResult', 'compaction')
        ORDER BY sequence LIMIT ${pageSize}
      `;
      const events: Array<TranscriptEvent> = [];
      for (const row of rows) {
        const { sequence } = row;
        if (row.role === "compaction") {
          events.push({ type: "compaction", id: String(sequence) });
          continue;
        }
        if (row.role === "toolResult") {
          // The harness appends results immediately after their reply in
          // declaration order, even when execution finishes out of order.
          events.push({
            type: "tool_end",
            id: toolId(reply, sequence - reply - 1),
            isError: row.failed === 1,
          });
          continue;
        }
        const entry = decodeMessage(row.message);
        if (entry.role === "user") {
          events.push(userMessage(String(sequence), entry.content));
        } else if (entry.role === "assistant") {
          reply = sequence;
          const text = contentText(entry.content);
          if (text) {
            events.push({ type: "agent_message", messageId: agentMessageId(sequence), text });
          }
          if (entry.stopReason === "length") {
            continue;
          }
          let index = 0;
          for (const block of entry.content) {
            if (block.type === "toolCall") {
              events.push({ type: "tool_start", id: toolId(reply, index++), name: block.name });
            }
          }
        }
      }
      const last = rows.at(-1);
      const next =
        last && last.sequence < through && rows.length === pageSize
          ? Option.some({ after: last.sequence, reply })
          : Option.none();
      return [events, next] as const;
    }),
  );
}
