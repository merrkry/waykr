import { randomUUID } from "node:crypto";
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  RcMap,
  Schema,
  Semaphore,
} from "effect";
import { make as makeClient, stdio, Transport } from "effect/ai/McpClient";
import type { McpClient } from "effect/ai/McpClient";
import type { McpClientError } from "effect/ai/McpClientError";
import { v2026_07_28 } from "effect/ai/McpProtocol";
import type { Tool } from "effect/ai/McpSchema";
import { ChildProcess } from "effect/process";

const Server = Schema.Struct({
  transport: Schema.Literal("stdio"),
  executable: Schema.NonEmptyString,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  cwd: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  description: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  ),
});

/** Trusted host configuration. The child inherits the host environment with env overrides.
 * Relative working directories resolve from the agent's working directory. */
export type McpServer = typeof Server.Type;

const connect = Effect.fnUntraced(function* (server: McpServer) {
  const transport = yield* stdio({
    command: ChildProcess.make(server.executable, server.args ?? [], {
      cwd: server.cwd,
      env: server.env,
      extendEnv: true,
      forceKillAfter: "1 second",
    }),
    protocol: v2026_07_28,
    maxMessageBytes: 1024 * 1024,
  });
  return yield* makeClient({
    name: "waykr",
    version: "0",
    timeout: server.timeoutMs ?? 10_000,
    discoveryLimits: { maxPages: 32, maxItems: 4096 },
  }).pipe(Effect.provideService(Transport, transport));
});

export interface Catalog {
  client: McpClient;
  id: string;
  expires: number;
  tools: ReadonlyMap<string, Tool>;
  instructions: string | undefined;
  description: string | undefined;
}

type State =
  | { status: "configured" }
  | { status: "pending"; fiber: Fiber.Fiber<Catalog, Error> }
  | { status: "ready"; catalog: Catalog }
  | { status: "unavailable"; error: string };

const discover = Effect.fnUntraced(function* (client: McpClient) {
  const { tools, cacheHint } = yield* client.listToolsWithCacheHint();
  const index = new Map<string, Tool>();
  let bytes = 0;
  for (const tool of tools) {
    if (!tool.name || tool.name.length > 1024 || index.has(tool.name)) {
      return yield* Effect.fail(new Error("Ambiguous MCP tool name"));
    }
    bytes += Buffer.byteLength(JSON.stringify(tool));
    if (bytes > 4 * 1024 * 1024) {
      return yield* Effect.fail(new Error("MCP catalog exceeds 4 MiB"));
    }
    index.set(tool.name, tool);
  }
  return {
    client,
    id: randomUUID(),
    tools: index,
    description: client.serverInfo?.description,
    instructions: client.instructions,
    expires: (yield* Clock.currentTimeMillis) + Math.min(cacheHint?.ttlMs ?? 30_000, 30_000),
  };
});

function callError({ reason }: McpClientError) {
  const code =
    reason._tag === "ProtocolError" && reason.code !== undefined ? " " + reason.code : "";
  const error = new Error("MCP call failed: " + reason._tag + code + ". The tool may have run.");
  error.name = "Mcp" + reason._tag;
  return error;
}

export const makeRegistry = Effect.fn("makeRegistry")(function* (
  servers: Readonly<Record<string, McpServer>>,
  resolve: (path: string) => string,
) {
  const aliases = Object.keys(servers).sort();
  if (aliases.length > 32) {
    return yield* Effect.fail(new Error("At most 32 MCP servers can be configured"));
  }
  const parse = Schema.decodeUnknownEffect(Server, { onExcessProperty: "error" });
  const configs = new Map<string, McpServer>();
  for (const alias of aliases) {
    if (!alias.trim() || alias.length > 128 || alias !== alias.trim()) {
      return yield* Effect.fail(new Error("Invalid MCP server alias"));
    }
    const server = yield* parse(servers[alias]).pipe(
      Effect.mapError(() => new Error("Invalid MCP server configuration")),
    );
    configs.set(alias, { ...server, cwd: resolve(server.cwd ?? ".") });
  }
  const clients = yield* RcMap.make({ lookup: connect, idleTimeToLive: Duration.infinity });
  const scope = yield* Effect.scope;

  function entry(name: string, config: McpServer) {
    let state: State = { status: "configured" };
    const load = Effect.gen(function* () {
      const client = yield* RcMap.get(clients, config);
      return yield* discover(client);
    }).pipe(
      Effect.mapError((error) =>
        "reason" in error ? new Error("MCP discovery failed: " + error.reason._tag) : error,
      ),
      Effect.tapError(() => RcMap.invalidate(clients, config)),
      Effect.scoped,
    );

    // A lookup only waits for discovery. The agent owns the work even if that script exits.
    const start = Effect.fnUntraced(function* () {
      const fiber = yield* Effect.forkIn(load, scope);
      state = { status: "pending", fiber };
      fiber.addObserver((exit) => {
        if (Exit.isSuccess(exit)) {
          state = { status: "ready", catalog: exit.value };
        } else {
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          state = { status: "unavailable", error: error?.message ?? "MCP discovery failed" };
        }
      });
      return fiber;
    });
    const get = Effect.fnUntraced(function* (refresh: boolean = false) {
      const now = yield* Clock.currentTimeMillis;
      if (!refresh && state.status === "ready" && state.catalog.expires > now) {
        return state.catalog;
      }
      return yield* Fiber.join(state.status === "pending" ? state.fiber : yield* start());
    });
    const snapshot = () => (state.status === "ready" ? state.catalog : undefined);
    const permits = Semaphore.makeUnsafe(8);
    const call = Effect.fnUntraced(
      function* (toolName: string, args: Schema.JsonObject) {
        const catalog = yield* get();
        const tool = catalog.tools.get(toolName);
        if (!tool) {
          return yield* Effect.fail(
            new Error("Unknown MCP tool. Check api(" + JSON.stringify(["mcp", name]) + ")."),
          );
        }
        // Never send an old descriptor to a replacement connection. Borrow the
        // client until the call settles, even if another script refreshes the list.
        const current = yield* RcMap.getOption(clients, config).pipe(Effect.mapError(callError));
        if (Option.isNone(current) || current.value !== catalog.client) {
          return yield* Effect.fail(new Error("MCP connection changed before dispatch"));
        }
        return yield* current.value
          .callTool({ tool, arguments: args }, { timeout: config.timeoutMs ?? 30_000 })
          .pipe(
            Effect.tapError(({ reason }) => {
              if (
                snapshot()?.client !== catalog.client ||
                !["TransportError", "ClosedError", "LimitError"].includes(reason._tag)
              ) {
                return Effect.void;
              }
              state = { status: "unavailable", error: "MCP connection lost" };
              return RcMap.invalidate(clients, config);
            }),
            Effect.mapError(callError),
          );
      },
      Effect.scoped,
      permits.withPermits(1),
    );

    function summary() {
      const catalog = snapshot();
      const description =
        config.description?.trim() ||
        catalog?.description?.trim() ||
        catalog?.instructions?.trim() ||
        (catalog && Array.from(catalog.tools.keys()).slice(0, 4).join(", "));
      return {
        name,
        status: state.status,
        ...(description && { description: description.slice(0, 160) }),
        ...(state.status === "unavailable" && { error: state.error }),
        ...(catalog && { count: catalog.tools.size }),
      };
    }
    return { get, call, summary, snapshot, start };
  }

  const entries = new Map<string, Omit<ReturnType<typeof entry>, "start">>();
  for (const [name, config] of configs) {
    const server = entry(name, config);
    entries.set(name, server);
    if (!config.description?.trim()) {
      yield* server.start();
    }
  }
  return {
    server: (name: string) => entries.get(name),
    inventory: () => Array.from(entries.values(), (server) => server.summary()),
  };
});

export type Registry = Effect.Success<ReturnType<typeof makeRegistry>>;
