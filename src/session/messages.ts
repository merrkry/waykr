import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

// Only keep what the conversation needs. Provider diagnostics, private thinking,
// tool implementation details and nested calls belong to separate tracing.
export function encodeMessage(message: Message) {
  switch (message.role) {
    case "assistant": {
      const { role, api, provider, model, timestamp, stopReason } = message;
      const content: AssistantMessage["content"] = [];
      for (const block of message.content) {
        if (block.type === "text") {
          content.push({ type: "text", text: block.text });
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
type StoredMessage = Exclude<Message, AssistantMessage> | Omit<AssistantMessage, "usage">;
const decode: (text: string) => StoredMessage = JSON.parse;
export function decodeMessage(text: string): Message {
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
