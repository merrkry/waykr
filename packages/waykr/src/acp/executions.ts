import { isDeepStrictEqual } from "node:util";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import type {
  BackgroundWork,
  SessionUpdate,
  StateUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import type { Agent, ExecutionInfo } from "../index.js";

type Work = ExecutionInfo["kind"];

function idFor(item: ExecutionInfo) {
  return item.toolCallId ?? item.kind + ":" + item.id;
}

function render(item: ExecutionInfo): SessionUpdate {
  const { status, output, stderr, exitCode, signal } = item;
  const capabilities = status === "running" ? { cancel: {} } : null;
  if (item.kind === "process") {
    const bytes = stderr?.length
      ? output.length
        ? Buffer.concat([output, Buffer.from("\n[stderr]\n"), stderr])
        : Buffer.concat([Buffer.from("[stderr]\n"), stderr])
      : Buffer.from(output);
    return {
      sessionUpdate: "terminal_update",
      terminalId: idFor(item),
      command: item.command ?? null,
      capabilities,
      output: { data: bytes.toString("base64") },
      ...(status !== "running" && {
        exitStatus: { ...(exitCode !== undefined && { exitCode }), ...(signal && { signal }) },
      }),
    };
  }
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: idFor(item),
    name: "exec",
    kind: "execute",
    title: item.label ? `QuickJS #${item.id} (${item.label})` : "QuickJS #" + item.id,
    status: status === "running" ? "in_progress" : status === "succeeded" ? "completed" : status,
    capabilities,
    content: output.length
      ? [{ type: "content", content: { type: "text", text: new TextDecoder().decode(output) } }]
      : [],
  };
}

// A transcript records observations. An execution can outlive any number of
// them. Only live supervisor IDs can confer a cancellation capability.
export function trackExecutions(
  agent: Pick<Agent, "executions" | "cancelExecution">,
  send: (update: SessionUpdate) => Promise<void>,
  enqueue: (deliver: () => Promise<void>) => Promise<void>,
) {
  const live = new Map<string, ExecutionInfo>();
  const observing = new Map<string, boolean>();
  // The transcript has the observation result, which may have preceded
  // cancellation. Keep recent terminal statuses without retaining output.
  const finished = new Map<string, "completed" | "cancelled" | "failed">();
  function remember(id: string, status: "completed" | "cancelled" | "failed") {
    finished.set(id, status);
    if (finished.size > 1024) {
      const oldest = finished.keys().next();
      if (!oldest.done) {
        finished.delete(oldest.value);
      }
    }
  }
  let state: StateUpdate = { state: "idle" };
  let background: Array<BackgroundWork> = [];
  let timer: NodeJS.Timeout | undefined;
  let closing = false;

  function schedule() {
    if (closing || timer || !(observing.size || live.size)) {
      return;
    }
    // One refresh at a time, even if the client is slow. Stop as soon as
    // both foreground observations and independently running work are gone.
    timer = setTimeout(() => {
      void enqueue(async () => {
        timer = undefined;
        await refresh();
      }).catch(() => {});
    }, 100);
  }

  async function refresh(next?: StateUpdate, replay = false) {
    const work = closing
      ? []
      : await agent.executions(Array.from(live.values(), (item) => item.id));
    const remaining = new Map(live);
    const snapshot: Array<BackgroundWork> = [];
    for (const item of work) {
      const id = idFor(item);
      const previous = live.get(id);
      remaining.delete(id);
      if (item.toolCallId && observing.has(id)) {
        observing.set(id, true);
      }
      if (
        !previous ||
        replay ||
        item.status !== "running" ||
        !isDeepStrictEqual(item.output, previous.output) ||
        !isDeepStrictEqual(item.stderr, previous.stderr)
      ) {
        await send(render(item));
        if (item.kind === "process" && (!previous || replay)) {
          await send({
            sessionUpdate: "tool_call_update",
            toolCallId: "launch:" + item.id,
            name: "spawn",
            title: item.label
              ? `Started process #${item.id} (${item.label})`
              : "Started process #" + item.id,
            kind: "execute",
            status: "completed",
            content: [{ type: "terminal", terminalId: id }],
          });
        }
      }
      if (item.status !== "running") {
        if (item.toolCallId) {
          remember(id, item.status === "succeeded" ? "completed" : item.status);
        }
        live.delete(id);
        continue;
      }
      // Reading a previously backgrounded execution does not take ownership
      // back from the supervisor. Keep it listed through its terminal update.
      const independent = !item.foreground || previous?.foreground === false;
      live.set(id, independent && item.foreground ? { ...item, foreground: false } : item);
      if (independent) {
        snapshot.push(
          item.kind === "process"
            ? { type: "terminal", terminalId: id }
            : { type: "tool_call", toolCallId: id },
        );
      }
    }
    // A completed record may already have expired before the next snapshot.
    for (const [id, item] of remaining) {
      live.delete(id);
      if (item.toolCallId) {
        remember(id, closing ? "cancelled" : "failed");
      }
      if (!closing && item.kind === "quickjs") {
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          status: "failed",
          title: "Execution record expired. Outcome unknown.",
          capabilities: null,
        });
      } else {
        await send(render({ ...item, status: "cancelled" }));
      }
    }
    if (next?.state === "idle") {
      for (const [id, bound] of observing) {
        if (!bound) {
          await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "cancelled" });
        }
      }
      observing.clear();
    }
    if (next || !isDeepStrictEqual(background, snapshot)) {
      background = snapshot;
      if (next) {
        state = next.state === "running" ? { state: "running" } : { state: "idle" };
      }
      await send({ sessionUpdate: "state_update", ...(next ?? state), background });
    }
    schedule();
  }

  return {
    refresh,
    start(id: string) {
      observing.set(id, false);
      schedule();
    },
    async end(id: string) {
      await refresh();
      const bound = observing.get(id);
      observing.delete(id);
      return bound;
    },
    async replay(id: string, start: boolean) {
      if (live.has(id)) {
        // The fresh snapshot follows replay_complete.
        return true;
      }
      const status = finished.get(id);
      if (!status) {
        return false;
      }
      if (start) {
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          name: "exec",
          title: "QuickJS",
          kind: "execute",
          status,
          capabilities: null,
        });
      }
      return true;
    },
    async cancel(this: void, kind: Work, id: string) {
      const item = live.get(id);
      if (!item || item.kind !== kind || !(await agent.cancelExecution(item.id))) {
        throw RequestError.invalidParams();
      }
      return {};
    },
    stop() {
      closing = true;
      clearTimeout(timer);
    },
  };
}
