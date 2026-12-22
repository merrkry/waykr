import { isAbsolute, resolve } from "node:path";
import { agent, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import type {
  AgentContext,
  NewSessionRequest,
  Stream,
} from "@agentclientprotocol/sdk/experimental/v2";
import { application } from "@waykr/agent/platform";
import { SessionError, SignInRequiredError } from "@waykr/client/contract";
import { Predicate } from "effect";
import type { connect } from "../client.js";
import type { Host } from "../index.js";
import type { SessionAgent } from "./session.js";
import { session } from "./session.js";

function workspace(params: NewSessionRequest) {
  if (
    !isAbsolute(params.cwd) ||
    params.additionalDirectories?.length ||
    params.mcpServers?.length ||
    Predicate.isNotNullish(params.systemPrompt)
  ) {
    throw RequestError.invalidParams(
      undefined,
      "Expected one absolute working directory without MCP servers or a system prompt",
    );
  }
  return resolve(params.cwd);
}

function failure(error: unknown, sessionId?: string): never {
  if (error instanceof SignInRequiredError) {
    throw RequestError.authRequired(undefined, "Run waykr auth login");
  }
  if (error instanceof SessionError) {
    switch (error.code) {
      case "notFound":
        if (sessionId !== undefined) {
          throw RequestError.sessionNotFound(sessionId);
        }
        break;
      case "invalidCursor":
      case "invalidForkPoint":
        throw RequestError.invalidParams(undefined, error.message);
      case "runActive":
      case "noActiveRun":
      case "queueFull":
      case "detached":
      case "detachLimit":
      case "busy":
      case "incompatibleModel":
      case "unknownModel":
      case "missingModel":
        throw RequestError.internalError(undefined, error.message);
    }
  }
  throw RequestError.internalError(
    undefined,
    "Check the working directory and Waykr configuration",
  );
}

type AcpHost = Host | Awaited<ReturnType<typeof connect>>;

export async function serve(host: AcpHost, stream: Stream, signal: AbortSignal) {
  const discovery = { agentsMd: true, skills: true, ...host.configuredDiscovery };
  const sessions = new Map<string, ReturnType<typeof session>>();
  function active(id: string) {
    const current = sessions.get(id);
    if (!current) {
      throw RequestError.sessionNotFound(id);
    }
    return current;
  }
  function attach(local: SessionAgent, client: AgentContext) {
    const { sessionId } = local;
    const current = session(local, (update) =>
      client.notify("session/update", { sessionId, update }),
    );
    sessions.set(sessionId, current);
    return current;
  }
  const app = agent()
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      info: application,
      capabilities: { session: {} },
    }))
    .onRequest("session/new", async ({ params, client }) => {
      const cwd = workspace(params);
      const local = await host
        .createSession({ cwd, discovery })
        .catch((error: unknown) => failure(error));
      attach(local, client);
      return { sessionId: local.sessionId };
    })
    .onRequest("session/list", async ({ params: { cwd, cursor } }) => {
      if (Predicate.isNotNullish(cwd) && !isAbsolute(cwd)) {
        throw RequestError.invalidParams();
      }
      const page = await host
        .listSessions({
          ...(Predicate.isNotNullish(cwd) && { cwd }),
          ...(Predicate.isNotNullish(cursor) && { cursor }),
        })
        .catch((error: unknown) => failure(error));
      return {
        ...page,
        sessions: page.sessions.map((entry) => ({
          ...entry,
          updatedAt: new Date(entry.updatedAt).toISOString(),
        })),
      };
    })
    .onRequest("session/resume", async ({ params, client }) => {
      const { sessionId, replayFrom } = params;
      const cwd = workspace(params);
      if (Predicate.isNotNullish(replayFrom) && replayFrom.type !== "start") {
        throw RequestError.invalidParams();
      }
      let current = sessions.get(sessionId);
      if (!current) {
        const local = await host
          .resumeSession(sessionId, { cwd, discovery })
          .catch((error: unknown) => failure(error, sessionId));
        current = attach(local, client);
      } else if (current.cwd !== cwd) {
        throw RequestError.invalidParams(
          undefined,
          "Close the active session before changing its working directory",
        );
      }
      await current.resume(Predicate.isNotNullish(replayFrom)).catch(() => {
        throw RequestError.internalError();
      });
      return {};
    })
    .onRequest("session/prompt", ({ params }) => active(params.sessionId).prompt(params))
    .onRequest("tool_call/cancel", ({ params }) =>
      active(params.sessionId).cancelExecution("quickjs", params.toolCallId),
    )
    .onRequest("terminal/cancel", ({ params }) =>
      active(params.sessionId).cancelExecution("process", params.terminalId),
    )
    .onNotification("session/cancel", ({ params }) => sessions.get(params.sessionId)?.cancel())
    .onRequest("session/close", async ({ params: { sessionId } }) => {
      const current = active(sessionId);
      sessions.delete(sessionId);
      await current.close().catch(() => {
        throw RequestError.internalError();
      });
      return {};
    });
  signal.throwIfAborted();
  const connection = app.connect(stream);
  const close = () => connection.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    await connection.closed;
  } finally {
    signal.removeEventListener("abort", close);
    await Promise.all([...sessions.values()].map((s) => s.close(true)));
  }
}
