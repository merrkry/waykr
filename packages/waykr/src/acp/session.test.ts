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

it("includes execution labels in ACP titles and formats stderr without leading newline", async () => {
  const updates: Array<SessionUpdate> = [];
  const current = session(
    {
      cwd: "/",
      sessionId: "s",
      async *transcript(): AsyncIterable<TranscriptEvent> {},
      async submit() {
        return { messageId: "1", runId: "r" };
      },
      abort() {},
      async executions() {
        return [
          {
            id: 7,
            label: "build",
            kind: "quickjs" as const,
            status: "running" as const,
            foreground: false,
            output: new TextEncoder().encode("compiling"),
          },
          {
            id: 8,
            parentId: 7,
            label: "tsc",
            kind: "process" as const,
            status: "running" as const,
            foreground: false,
            command: "tsc",
            output: new Uint8Array(),
            stderr: new TextEncoder().encode("warn"),
          },
        ];
      },
      async cancelExecution() {
        return true;
      },
      async close() {},
    },
    async (update) => {
      updates.push(update);
    },
  );
  await current.resume(false);
  expect(updates).toContainEqual(
    expect.objectContaining({
      sessionUpdate: "tool_call_update",
      toolCallId: "quickjs:7",
      title: "QuickJS #7 (build)",
    }),
  );
  expect(updates).toContainEqual(
    expect.objectContaining({
      sessionUpdate: "tool_call_update",
      toolCallId: "launch:8",
      title: "Started process #8 (tsc)",
    }),
  );
  expect(updates).toContainEqual(
    expect.objectContaining({
      sessionUpdate: "terminal_update",
      terminalId: "process:8",
      output: { data: Buffer.from("[stderr]\nwarn").toString("base64") },
    }),
  );
  await current.close(true);
});
