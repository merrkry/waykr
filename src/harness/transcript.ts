import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Effect, FileSystem } from "effect";

// Keep Pi's message shape, including tool calls, thinking blocks and usage.
// Mark one-request notices so they can be distinguished from user input.
export const openTranscript = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(path, { flag: "wx", mode: 0o600 });
  const encoder = new TextEncoder();
  return (message: AgentMessage & { transient?: true }) =>
    file.writeAll(encoder.encode(JSON.stringify(message) + "\n"));
});
