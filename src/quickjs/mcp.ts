import { Effect, Schema } from "effect";
import { CallToolResult } from "effect/ai/McpSchema";
import { parseJson } from "../json.js";
import type { Registry } from "../mcp/registry.js";
import { binding, inlineBytes } from "./backend.js";

// Restore the MCP JSON representation, including Base64 for binary content.
const encode = Schema.encodeEffect(Schema.fromJsonString(CallToolResult));

export function mcpBinding(registry: Registry) {
  return binding(
    Schema.Tuple([Schema.String, Schema.String, Schema.optionalKey(Schema.JsonObject)]),
    Effect.fnUntraced(function* ([alias, name, args]) {
      const server = registry.server(alias);
      if (!server) {
        return yield* Effect.fail(new Error('Unknown MCP server. Check api("mcp").'));
      }
      const result = yield* server.call(name, args ?? {});
      const encoded = yield* encode(result).pipe(
        Effect.mapError(() => new Error("Cannot encode MCP result. The tool has already run.")),
      );
      if (Buffer.byteLength(encoded) > inlineBytes) {
        return yield* Effect.fail(new Error("MCP reply exceeds 1 MiB. The tool has already run."));
      }
      return parseJson(encoded);
    }),
  );
}
