import { expect, it } from "@effect/vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { RunOptions, RunResult, TranscriptEvent } from "../index.js";
import { session } from "./session.js";

it("delivers a committed message once when replay overtakes live events", async () => {
  const sessionId = "session";
  const runId = "run";
  const messageId = "2";
  const completion = Promise.withResolvers<RunResult>();
  const user = { type: "user_message", messageId, content: "question" } as const;
  const response = { type: "agent_message", messageId: "agent:3", text: "answer" } as const;
  const history: Array<TranscriptEvent> = [user];
  let progress: RunOptions["onEvent"];
  const updates: Array<SessionUpdate> = [];
  const current = session(
    {
      cwd: "/",
      sessionId,
      async *transcript(): AsyncIterable<TranscriptEvent> {
        yield* history;
      },
      async submit(_, options) {
        progress = options?.onEvent;
        return { messageId, runId, completion: completion.promise };
      },
      abort() {},
      async executions() {
        return [];
      },
      async cancelExecution() {
        return false;
      },
      async close() {},
    },
    async (update) => {
      updates.push(update);
    },
  );
  await current.prompt({ sessionId, prompt: [{ type: "text", text: user.content }] });
  const replay = current.resume(true);
  await progress?.({ ...user, runId, sessionId });
  await replay;
  expect(updates.map((u) => u.sessionUpdate)).toEqual([
    "user_message",
    "replay_complete",
    "state_update",
  ]);
  expect(updates.at(-1)).toMatchObject({ state: "running" });
  updates.length = 0;
  history.push(response);
  await current.resume(true);
  await progress?.({ ...response, runId, sessionId });
  await progress?.({ ...response, messageId: "agent:4", text: "next", runId, sessionId });
  expect(updates.filter((u) => u.sessionUpdate === "user_message")).toHaveLength(1);
  expect(updates.filter((u) => u.sessionUpdate === "agent_message")).toHaveLength(2);
  expect(updates[3]).toEqual({ sessionUpdate: "state_update", background: [], state: "running" });
  completion.reject(new Error("lost server"));
  await current.close();
  expect(updates.at(-1)).toMatchObject({ state: "idle", stopReason: "error" });
});
