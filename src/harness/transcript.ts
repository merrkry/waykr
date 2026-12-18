import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Effect, FileSystem, Semaphore } from "effect";
import type { ApiQuery } from "../quickjs/api.js";
import type { Compaction } from "../session/messages.js";

// Keep Pi's message shape, including tool calls, thinking blocks and usage.
// Mark one-request notices so they can be distinguished from user input.
export const openTranscript = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(path, { flag: "wx", mode: 0o600 });
  const encoder = new TextEncoder();
  // Background queries can arrive while Pi is recording a message.
  const lock = yield* Semaphore.make(1);
  return (entry: (AgentMessage & { transient?: true }) | ApiQuery | Compaction) =>
    lock.withPermits(1)(
      file.writeAll(encoder.encode(JSON.stringify(entry) + "\n")).pipe(Effect.uninterruptible),
    );
});
