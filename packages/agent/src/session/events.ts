import type {
  ImageContent,
  TextContent,
  ToolCall,
  UserMessage,
  SystemMessage,
} from "@earendil-works/pi-ai";
import type { SessionEvent } from "./messages.js";

type Block = TextContent | ImageContent | ToolCall;
interface Replay {
  provider_thinking_level: string | null;
  text_signatures: string | null;
  namespaces: string | null;
}

export type EventRow = ReturnType<typeof metadata> &
  Replay & {
    sequence: number;
    timestamp: number;
    content: string;
    is_string: number;
  };

function metadata(message: SessionEvent) {
  const { role } = message;
  switch (role) {
    case "user":
    case "notice":
      return { role } as const;
    case "assistant":
      return {
        role,
        api: message.api,
        provider: message.provider,
        model: message.model,
        stop_reason: message.stopReason,
      } as const;
    case "toolResult":
      return {
        role,
        tool_call_id: message.toolCallId,
        tool_name: message.toolName,
        is_error: Number(message.isError),
      } as const;
    case "compaction":
      return {
        role,
        from_sequence: message.fromSequence,
        through_sequence: message.throughSequence,
      } as const;
    case "system":
      return {
        role,
        sections: JSON.stringify(message.sections) ?? null,
        tools_added: JSON.stringify(message.toolsAdded) ?? null,
        tools_removed: JSON.stringify(message.toolsRemoved) ?? null,
      } as const;
  }
}

// Whitelist visible fields, including within blocks. Never archive thinking,
// diagnostics, nested calls or tool implementation details as conversation.
export function encodeEvent(message: SessionEvent) {
  const responses =
    message.role === "assistant" &&
    ["openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(message.api);
  const input = message.role === "compaction" ? message.summary : message.content;
  const blocks: Array<Block> = [];
  const signatures: Record<number, string> = {};
  const namespaces: Record<number, string> = {};
  if (typeof input === "string") {
    blocks.push({ type: "text", text: input });
  } else {
    for (const block of input) {
      switch (block.type) {
        case "thinking":
          break;
        case "text":
          // Responses uses textSignature for the visible message ID and phase.
          // Other APIs can put private reasoning signatures in the same field.
          if (
            typeof block.textSignature === "string" &&
            (message.role !== "assistant" || responses)
          ) {
            signatures[blocks.length] = block.textSignature;
          }
          blocks.push({ type: "text", text: block.text });
          break;
        case "image":
          blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
          break;
        case "toolCall":
          if (responses && typeof block.namespace === "string") {
            namespaces[blocks.length] = block.namespace;
          }
          blocks.push({
            type: "toolCall",
            id: block.id,
            name: block.name,
            arguments: block.arguments,
          });
          break;
      }
    }
  }
  const row = {
    ...metadata(message),
    timestamp: message.timestamp,
    content: JSON.stringify(blocks),
    is_string: Number(typeof input === "string"),
  };
  const replay: Replay = {
    provider_thinking_level:
      responses && typeof message.providerThinkingLevel === "string"
        ? message.providerThinkingLevel
        : null,
    text_signatures: Object.keys(signatures).length ? JSON.stringify(signatures) : null,
    namespaces: Object.keys(namespaces).length ? JSON.stringify(namespaces) : null,
  };
  return {
    row,
    replay: Object.values(replay).some((value) => value !== null) ? replay : undefined,
  };
}

const parseBlocks: <T extends Block>(json: string) => Array<T> = JSON.parse;
const parseMap: (json: string) => Record<number, string> = JSON.parse;
const parseSections: (json: string) => NonNullable<SystemMessage["sections"]> = JSON.parse;
const parseTools: (json: string) => NonNullable<SystemMessage["toolsAdded"]> = JSON.parse;
const parseRemoved: (json: string) => NonNullable<SystemMessage["toolsRemoved"]> = JSON.parse;

function restore<T extends Block>(row: { content: string } & Partial<Replay>) {
  const blocks = parseBlocks<T>(row.content);
  if (row.text_signatures || row.namespaces) {
    const signatures = row.text_signatures ? parseMap(row.text_signatures) : {};
    const namespaces = row.namespaces ? parseMap(row.namespaces) : {};
    for (const [i, block] of blocks.entries()) {
      if (block.type === "text" && signatures[i] !== undefined) {
        block.textSignature = signatures[i];
      } else if (block.type === "toolCall" && namespaces[i] !== undefined) {
        block.namespace = namespaces[i];
      }
    }
  }
  return blocks;
}

function text(row: { content: string }) {
  const [block] = parseBlocks<TextContent>(row.content);
  if (!block) {
    throw new Error("Missing text block");
  }
  return block.text;
}

export function userContent(
  row: { content: string; is_string: number } & Partial<Replay>,
): UserMessage["content"] {
  return row.is_string ? text(row) : restore<TextContent | ImageContent>(row);
}

export function assistantContent(row: { content: string } & Partial<Replay>) {
  return restore<TextContent | ToolCall>(row);
}

export function decodeEvent(row: EventRow): SessionEvent {
  const { role, timestamp } = row;
  switch (role) {
    case "compaction":
      return {
        role,
        timestamp,
        fromSequence: row.from_sequence,
        throughSequence: row.through_sequence,
        summary: text(row),
      };
    case "notice":
      return { role, timestamp, content: text(row) };
    case "system":
      return {
        role,
        content: row.is_string ? text(row) : restore<TextContent>(row),
        ...(row.tools_added && { toolsAdded: parseTools(row.tools_added) }),
        ...(row.tools_removed && { toolsRemoved: parseRemoved(row.tools_removed) }),
        timestamp,
        ...(row.sections && { sections: parseSections(row.sections) }),
      };
    case "user":
      return {
        role,
        timestamp,
        content: userContent(row),
      };
    case "toolResult":
      return {
        role,
        timestamp,
        content: restore<TextContent | ImageContent>(row),
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        isError: row.is_error === 1,
      };
    case "assistant":
      return {
        role,
        timestamp,
        content: assistantContent(row),
        api: row.api,
        provider: row.provider,
        model: row.model,
        stopReason: row.stop_reason,
        ...(row.provider_thinking_level !== null && {
          providerThinkingLevel: row.provider_thinking_level,
        }),
        // Pi requires usage even for historical replies that incur no new charges.
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
  }
}
