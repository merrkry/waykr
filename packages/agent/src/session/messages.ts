import type { AssistantMessage, Message, SystemMessage, ToolCall } from "@earendil-works/pi-ai";

export interface Compaction {
  role: "compaction";
  timestamp: number;
  fromSequence: number;
  throughSequence: number;
  summary: string;
}

// Only the provider adapter presents a notice as user-role input.
export interface Notice {
  role: "notice";
  timestamp: number;
  content: string;
}

export type SessionEvent = Message | Compaction | Notice;

export interface ConversationEntry {
  sequence: number;
  message: Message;
  interrupted?: true;
}

export interface SessionContext {
  initial?: SystemMessage;
  compaction?: Compaction;
  entries: Array<ConversationEntry>;
  pending?: { sequence: number; timestamp: number; calls: Array<ToolCall>; received: number };
}

// Results commit in declaration order. A missing suffix says nothing about
// which operations ran. Keep the warning out of the archived observations.
export function interruptBatch(context: SessionContext) {
  const pending = context.pending;
  if (!pending) {
    return;
  }
  delete context.pending;
  for (const call of pending.calls.slice(pending.received)) {
    context.entries.push({
      // Include the warning with the last real event when compacting the batch.
      sequence: pending.sequence + pending.received,
      interrupted: true,
      message: {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        timestamp: pending.timestamp,
        isError: true,
        content: [
          {
            type: "text",
            text: "No result was recorded before the run ended. The operation may have taken effect. Check the current state before repeating it.",
          },
        ],
      },
    });
  }
}

export function project(context: SessionContext, sequence: number, message: SessionEvent) {
  if (message.role === "toolResult") {
    if (context.pending && ++context.pending.received === context.pending.calls.length) {
      delete context.pending;
    }
  } else {
    interruptBatch(context);
  }
  if (message.role === "notice") {
    return;
  }
  if (message.role === "assistant" && message.stopReason === "length") {
    // Archive the partial reply, but never send unexecuted calls as pending work.
    const content = message.content.filter((block) => block.type === "text");
    if (content.length) {
      context.entries.push({ sequence, message: { ...message, content } });
    }
    return;
  }
  if (message.role === "compaction") {
    context.compaction = message;
    context.entries = context.entries.filter((entry) => entry.sequence > message.throughSequence);
  } else if (message.role === "system" && message.toolsAdded) {
    // The full initial prompt declares exec. Fork and MCP updates only supply sections.
    context.initial = message;
  } else {
    if (message.role === "assistant") {
      const calls = message.content.filter((block) => block.type === "toolCall");
      if (calls.length) {
        context.pending = { sequence, timestamp: message.timestamp, calls, received: 0 };
      }
    }
    context.entries.push({ sequence, message });
  }
}

export function forkNotice(source: string, sequence: number, timestamp: number): SystemMessage {
  return {
    role: "system",
    timestamp,
    content: "",
    sections: {
      fork:
        `This session inherited the conversation from session ${source} through sequence ${sequence}. The original session can continue independently. ` +
        "The fork copied no files or running work. Execution IDs in the inherited history belong to a different supervisor. Check the current workspace before relying on earlier observations.",
    },
  };
}

// Only keep what the conversation needs. Provider diagnostics, private thinking,
// tool implementation details and nested calls belong to separate tracing.
export function encodeMessage(message: SessionEvent) {
  switch (message.role) {
    case "assistant": {
      const { role, api, provider, model, timestamp, stopReason } = message;
      const content: AssistantMessage["content"] = [];
      for (const block of message.content) {
        if (block.type === "text") {
          // Responses uses textSignature for the visible message ID and phase.
          // Other APIs can put private reasoning signatures in the same field.
          const { type, text, textSignature } = block;
          content.push({
            type,
            text,
            ...(api === "openai-responses" && textSignature !== undefined && { textSignature }),
          });
        } else if (block.type === "toolCall") {
          const { type, id, name, arguments: args } = block;
          content.push({ type, id, name, arguments: args });
        }
      }
      return JSON.stringify({ role, content, api, provider, model, timestamp, stopReason });
    }
    case "toolResult": {
      const { role, toolCallId, toolName, content, isError, timestamp } = message;
      return JSON.stringify({ role, toolCallId, toolName, content, isError, timestamp });
    }
    default:
      return JSON.stringify(message);
  }
}

// Pi requires usage even for historical replies that incur no new charges.
type StoredMessage =
  | Compaction
  | Notice
  | Exclude<Message, AssistantMessage>
  | Omit<AssistantMessage, "usage">;
const decode: (text: string) => StoredMessage = JSON.parse;
export function decodeMessage(text: string): SessionEvent {
  const message = decode(text);
  if (message.role !== "assistant") {
    return message;
  }
  return {
    ...message,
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
