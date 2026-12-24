import { ContentBlock, RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import type {
  PromptRequest,
  SessionUpdate,
  StateUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import { trackExecutions } from "./executions.js";
import type { Agent, RunEvent, RunResult, TranscriptEvent } from "../index.js";

function input(block: ContentBlock) {
  if (ContentBlock.isText(block)) {
    return { type: "text" as const, text: block.text };
  }
  if (ContentBlock.isResourceLink(block)) {
    // A reference is not permission to fetch or open the resource.
    return { type: "text" as const, text: JSON.stringify({ name: block.name, uri: block.uri }) };
  }
  throw RequestError.invalidParams(undefined, "Expected text or a resource link");
}

function update(event: TranscriptEvent): SessionUpdate {
  switch (event.type) {
    case "user_message":
      return {
        sessionUpdate: event.type,
        messageId: event.messageId,
        content:
          typeof event.content === "string"
            ? [{ type: "text", text: event.content }]
            : event.content,
      };
    case "agent_message":
      return {
        sessionUpdate: event.type,
        messageId: event.messageId,
        content: [{ type: "text", text: event.text }],
      };
    case "tool_start":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: event.id,
        name: event.name,
        title: event.name,
        status: "in_progress",
      };
    case "tool_interrupted":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: event.id,
        status: "cancelled",
        title: "Observation interrupted. Operation outcome unknown.",
      };
    case "tool_end":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: event.id,
        status: event.isError ? "failed" : "completed",
      };
    case "compaction":
      return { sessionUpdate: "compaction_update", compactionId: event.id, status: "completed" };
  }
}

function idle(reason: RunResult["reason"]): StateUpdate {
  switch (reason) {
    case "completed":
      return { state: "idle", stopReason: "end_turn" };
    case "length":
      return { state: "idle", stopReason: "max_tokens" };
    case "aborted":
      return { state: "idle", stopReason: "cancelled" };
    default:
      // Provider and storage errors can include credentials or private diagnostics.
      return {
        state: "idle",
        stopReason: "error",
        error: { code: -32_603, message: "Agent run failed" },
      };
  }
}

export type SessionAgent = Pick<
  Agent,
  "sessionId" | "cwd" | "transcript" | "submit" | "close" | "executions" | "cancelExecution"
> & {
  abort(): void | Promise<void>;
};

export function session(agent: SessionAgent, send: (update: SessionUpdate) => Promise<void>) {
  let running: string | undefined;
  const submissions = new Set<Promise<void>>();
  let pending = Promise.resolve();
  // Serialize delivery, not requests. A replay occupies one slot so that
  // concurrent live updates follow the snapshot and cancellation stays responsive.
  function enqueue(deliver: () => Promise<void>) {
    const next = pending.then(deliver);
    pending = next.catch(() => {});
    return next;
  }

  const work = trackExecutions(agent, send, enqueue);
  function finish(runId: string, reason: RunResult["reason"]) {
    if (running === runId) {
      running = undefined;
      return enqueue(() => work.refresh(idle(reason)));
    }
  }

  // The host can commit a message before its live RPC event reaches us.
  // Remember only the last replayed turn. Progress is ordered and each
  // callback must finish before the host can advance to another prompt.
  const replayed = new Set<string>();
  let announcedRun: string | undefined;
  async function display(event: TranscriptEvent, replay = false) {
    const key = event.type + ":" + ("messageId" in event ? event.messageId : event.id);
    // A replay can win the display race, but only live events drive observation.
    if (event.type === "tool_start" && !replay) {
      work.start(event.id);
    }
    const bound = event.type === "tool_end" && !replay && (await work.end(event.id));
    if (!replay && (replayed.delete(key) || bound)) {
      return;
    }
    if (event.type === "user_message") {
      replayed.clear();
    }
    if (replay) {
      replayed.add(key);
    }
    if (
      replay &&
      "id" in event &&
      event.type !== "compaction" &&
      (await work.replay(event.id, event.type === "tool_start"))
    ) {
      return;
    }
    await send(update(event));
  }

  function progress(event: RunEvent) {
    switch (event.type) {
      case "run_start":
      case "request_start":
      case "request_end":
        return;
      case "user_message":
        running = event.runId;
        return enqueue(async () => {
          await display(event);
          if (event.runId !== announcedRun) {
            announcedRun = event.runId;
            await work.refresh({ state: "running" });
          }
        });
      case "run_end":
        return finish(event.runId, event.reason);
      case "text_reset":
        return enqueue(() =>
          send({ sessionUpdate: "agent_message", messageId: event.messageId, content: [] }),
        );
      case "text_delta":
        return enqueue(() =>
          send({
            sessionUpdate: "agent_message_chunk",
            messageId: event.messageId,
            content: { type: "text", text: event.text },
          }),
        );
      default:
        return enqueue(() => display(event));
    }
  }

  return {
    cwd: agent.cwd,
    cancel: () => agent.abort(),
    cancelExecution: work.cancel,
    async close(disconnected = false) {
      work.stop();
      await agent.close();
      // The close response can overtake the last frame of a remote run.
      // Let every accepted prompt publish its final state before replying.
      await Promise.all(submissions);
      await pending;
      if (!disconnected) {
        await work.refresh();
      }
    },
    async prompt({ prompt, idempotencyKey }: PromptRequest) {
      if (!prompt.length) {
        throw RequestError.invalidParams();
      }
      const blocks = prompt.map(input);
      const inserted = agent
        .submit(blocks, {
          ...(typeof idempotencyKey === "string" && { idempotencyKey }),
          steer: true,
          onEvent: progress,
        })
        .catch((error: unknown) => {
          if (error instanceof Error && error.name === "AbortError") {
            throw RequestError.requestCancelled();
          }
          if (error instanceof RangeError) {
            throw RequestError.invalidParams();
          }
          throw RequestError.internalError(undefined, "Could not insert prompt");
        });
      // Cancellation can detach an in-flight event callback. Completion remains
      // authoritative even if run_end never reaches it, or a storage write fails.
      const settled = inserted.then(
        async ({ completion, runId }) => {
          if (!completion) {
            return;
          }
          running = runId;
          const reason = await completion.then(
            (result) => result.reason,
            () => "storage_error" as const,
          );
          void finish(runId, reason);
        },
        () => {},
      );
      submissions.add(settled);
      void settled.then(() => submissions.delete(settled));
      return { messageId: (await inserted).messageId };
    },
    resume(replay: boolean) {
      const snapshot = replay ? agent.transcript() : undefined;
      const runId = running;
      const state: StateUpdate = runId ? { state: "running" } : { state: "idle" };
      return enqueue(async () => {
        if (snapshot) {
          replayed.clear();
          for await (const event of snapshot) {
            await display(event, true);
          }
          await send({ sessionUpdate: "replay_complete" });
        }
        announcedRun = runId;
        await work.refresh(state, true);
      });
    },
  };
}
