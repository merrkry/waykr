import { Effect, Schema } from "effect";
import { CallToolResult } from "effect/ai/McpSchema";
import { json } from "../execution/result.js";
import type { Part } from "../execution/attachments.js";
import { describe, listTools, search, servers, withCatalog } from "../mcp/discovery.js";
import type { Registry } from "../mcp/registry.js";
import type { Host } from "../runtime.js";
import { binding } from "./backend.js";
import type { Bindings } from "./backend.js";

const Server = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const ToolName = Schema.NonEmptyString.check(Schema.isMaxLength(1024));
const Query = Schema.String.check(Schema.isMaxLength(256), Schema.isPattern(/\S/));
const Refresh = Schema.Struct({ refresh: Schema.optionalKey(Schema.Boolean) });
const Page = Schema.Struct({
  ...Refresh.fields,
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
});
const Scope = Schema.Struct({ server: Schema.optionalKey(Server) });

export function catalogBindings(registry: Registry): Bindings {
  return {
    "mcpCatalog.servers": binding(Schema.Tuple([]), () =>
      Effect.succeed({ servers: servers(registry) }),
    ),
    "mcpCatalog.tools": binding(Schema.Tuple([Server, Page]), ([server, options]) =>
      withCatalog(registry, server, options, (catalog) =>
        listTools(server, catalog, options.cursor),
      ),
    ),
    "mcpCatalog.describe": binding(
      Schema.Tuple([Server, ToolName, Refresh]),
      ([server, tool, options]) =>
        withCatalog(registry, server, options, (catalog) => describe(server, tool, catalog)),
    ),
    "mcpCatalog.search": binding(Schema.Tuple([Query, Scope]), ([query, { server }]) =>
      search(registry, query, server),
    ),
  };
}

// Restore the MCP JSON representation, including Base64 for binary content.
const encode = Schema.encodeEffect(Schema.fromJsonString(CallToolResult));
const encoder = new TextEncoder();

function* parts(result: CallToolResult): Iterable<Part> {
  for (const block of result.content) {
    switch (block.type) {
      case "text":
        yield { type: "text", text: block.text };
        break;
      case "audio":
      case "image":
        yield {
          type: "reference",
          reference: { type: block.type, mimeType: block.mimeType },
          data: block.data,
        };
        break;
      case "resource": {
        const { uri, mimeType } = block.resource;
        yield {
          type: "reference",
          reference: { type: block.type, uri, ...(mimeType && { mimeType }) },
          data:
            "blob" in block.resource ? block.resource.blob : encoder.encode(block.resource.text),
        };
        break;
      }
      case "resource_link":
        yield {
          type: "reference",
          reference: { type: block.type, uri: block.uri, name: block.name },
        };
        break;
    }
  }
}

export interface McpExecution {
  readonly kind: "mcp";
  isError?: boolean;
  readonly server: string;
  readonly tool: string;
}

export function mcpBinding(registry: Registry, host: Host, parentId: number) {
  return binding(
    Schema.Tuple([Server, ToolName, Schema.optionalKey(Schema.JsonObject)]),
    Effect.fnUntraced(function* ([alias, tool, args]) {
      const server = registry.server(alias);
      if (!server) {
        return yield* Effect.fail(new Error("Unknown MCP server. Check mcpCatalog.servers()."));
      }
      const execution: McpExecution = { kind: "mcp", server: alias, tool };
      return yield* host.start(
        alias + "." + tool,
        (_, id) => ({
          execution,
          run: Effect.gen(function* () {
            const call = server.call(tool, args ?? {});
            const result = yield* host.trace
              ? Effect.tapError(call, (error) => {
                  if (error.name === "McpTimeoutError") {
                    host.trace?.({ type: "mcpTimeout", server: alias, tool });
                  }
                  return Effect.void;
                })
              : call;
            execution.isError = result.isError ?? false;
            const encoded = yield* encode(result).pipe(
              Effect.mapError(
                () => new Error("Cannot encode MCP result. The tool has already run."),
              ),
            );
            yield* host
              .retain(id, encoder.encode(encoded), parts(result))
              .pipe(
                Effect.mapError(
                  () =>
                    new Error(
                      "Cannot retain MCP reply in output history. The tool has already run.",
                    ),
                ),
              );
            return json({ isError: execution.isError, source: { type: "reply", id } });
          }),
        }),
        { parentId, lane: "maxMcp" },
      );
    }),
  );
}
