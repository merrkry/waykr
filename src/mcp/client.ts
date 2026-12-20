import { Effect, Schema } from "effect";
import { http, make, stdio, Transport } from "effect/ai/McpClient";
import { v2025_06_18, v2025_11_25, v2026_07_28 } from "effect/ai/McpProtocol";
import { FetchHttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import type { Environment } from "../environment.js";
import { childEnv } from "../process/env.js";
import { application } from "../application.js";

const protocols = {
  "2026-07-28": v2026_07_28,
  "2025-11-25": v2025_11_25,
  "2025-06-18": v2025_06_18,
};
const common = {
  description: Schema.optionalKey(Schema.String),
  protocolVersion: Schema.optionalKey(Schema.Literals(["2026-07-28", "2025-11-25", "2025-06-18"])),
  maxMessageBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 * 1024 * 1024 })),
  ),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  ),
};
const Server = Schema.Union([
  Schema.Struct({
    ...common,
    transport: Schema.Literal("stdio"),
    executable: Schema.NonEmptyString,
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    cwd: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.Struct({
    ...common,
    transport: Schema.Literal("http"),
    url: Schema.String,
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
]);

/** Trusted host configuration. The protocol defaults to 2026-07-28 without fallback.
 * A stdio child uses the session process environment with env overrides and resolves relative
 * working directories from the agent cwd. Streamable HTTP uses the configured endpoint
 * directly and reserves protocol headers for the client. The transport limit
 * defaults to 1 MiB and can be raised to 8 MiB for source-backed replies. */
export type McpServer = typeof Server.Type;

const invalid = () => new Error("Invalid MCP server configuration");
const parse = Schema.decodeUnknownEffect(Server, { onExcessProperty: "error" });

export const configure = Effect.fnUntraced(function* (
  input: unknown,
  resolve: (path: string) => string,
) {
  const server = yield* parse(input).pipe(Effect.mapError(invalid));
  if (server.transport === "stdio") {
    return { ...server, cwd: resolve(server.cwd ?? ".") };
  }
  const url = URL.parse(server.url);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    return yield* Effect.fail(invalid());
  }
  const headers = yield* Effect.try({
    try: () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(server.headers ?? {})) {
        if (
          /^(mcp-|accept$|content-type$|content-length$|host$)/i.test(name) ||
          headers.has(name)
        ) {
          throw invalid();
        }
        headers.set(name, value);
      }
      return Object.fromEntries(headers);
    },
    catch: invalid,
  });
  return { ...server, url: url.href, headers };
});

export const connect = Effect.fnUntraced(function* (
  server: McpServer,
  processEnv: Environment["processEnv"],
) {
  const protocol = protocols[server.protocolVersion ?? "2026-07-28"];
  const maxMessageBytes = server.maxMessageBytes ?? 1024 * 1024;
  const transport =
    server.transport === "stdio"
      ? yield* stdio({
          command: ChildProcess.make(server.executable, server.args ?? [], {
            cwd: server.cwd,
            env: { ...processEnv, ...childEnv(server.env ?? {}) },
            forceKillAfter: "1 second",
          }),
          protocol,
          maxMessageBytes,
        })
      : yield* http({ url: server.url, headers: server.headers, protocol, maxMessageBytes }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        );
  return yield* make({
    ...application,
    timeout: server.timeoutMs ?? 10_000,
    discoveryLimits: { maxPages: 32, maxItems: 4096 },
  }).pipe(Effect.provideService(Transport, transport));
});
