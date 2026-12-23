import { contentText } from "@earendil-works/pi-ai";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import type { TranscriptEvent } from "@waykr/client/contract";
import { Effect, Option, Stream } from "effect";
import { assistantContent, userContent } from "./events.js";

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

type Row = { sequence: number } & (
  | { role: "user"; content: string; is_string: number }
  | { role: "assistant"; content: string; stop_reason: string }
  | { role: "toolResult"; is_error: number }
  | { role: "compaction" }
);

const pageSize = 16;

export function transcript(
  sql: SqliteClient.SqliteClient,
  sessionId: string,
  through: number,
  liveReply?: number,
) {
  // A fixed upper bound makes this a snapshot without holding a transaction
  // while a client consumes it. Tool batches can cross a page boundary.
  const start = { after: 0, reply: 0, calls: 0, received: 0 };
  return Stream.paginate(start, ({ after, reply, calls, received }) =>
    Effect.gen(function* () {
      const rows = yield* sql<Row>`
        SELECT sequence, role, is_error, stop_reason, is_string,
          CASE WHEN role IN ('user', 'assistant') THEN content END AS content
        FROM events
        WHERE session_id = ${sessionId} AND sequence > ${after} AND sequence <= ${through}
          AND role IN ('user', 'assistant', 'toolResult', 'compaction')
        ORDER BY sequence LIMIT ${pageSize}
      `;
      const events: Array<TranscriptEvent> = [];
      function finishBatch() {
        while (received < calls && reply !== liveReply) {
          events.push({ type: "tool_interrupted", id: toolId(reply, received++) });
        }
      }
      for (const row of rows) {
        const { sequence } = row;
        if (row.role === "toolResult") {
          // The harness appends results immediately after their reply in
          // declaration order, even when execution finishes out of order.
          events.push({
            type: "tool_end",
            id: toolId(reply, received++),
            isError: row.is_error === 1,
          });
          continue;
        }
        finishBatch();
        if (row.role === "compaction") {
          events.push({ type: "compaction", id: String(sequence) });
          continue;
        }
        if (row.role === "user") {
          events.push(userMessage(String(sequence), userContent(row)));
        } else if (row.role === "assistant") {
          reply = sequence;
          calls = 0;
          received = 0;
          const content = assistantContent(row);
          const text = contentText(content);
          if (text) {
            events.push({ type: "agent_message", messageId: agentMessageId(sequence), text });
          }
          if (row.stop_reason === "length") {
            continue;
          }
          for (const block of content) {
            if (block.type === "toolCall") {
              events.push({ type: "tool_start", id: toolId(reply, calls++), name: block.name });
            }
          }
        }
      }
      const last = rows.at(-1);
      if (last && last.sequence < through && rows.length === pageSize) {
        return [events, Option.some({ after: last.sequence, reply, calls, received })] as const;
      }
      finishBatch();
      return [events, Option.none()] as const;
    }),
  );
}
