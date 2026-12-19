import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import { Schema } from "effect";

const legacy = process.env["WAYKR_LEGACY"];
const label = process.env["WAYKR_SERVER"];
const log = (event: string) => appendFileSync(label + ".log", event + "\n");
const hint = { ttlMs: 60_000, cacheScope: "private" };
const tool = (name: string) => ({
  name,
  description: label,
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  outputSchema: { type: "object" },
});
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Number),
      method: Schema.String,
      params: Schema.optionalKey(
        Schema.Struct({
          protocolVersion: Schema.optionalKey(Schema.String),
          cursor: Schema.optionalKey(Schema.String),
          name: Schema.optionalKey(Schema.String),
          arguments: Schema.optionalKey(Schema.JsonObject),
          _meta: Schema.optionalKey(
            Schema.Struct({
              "io.modelcontextprotocol/protocolVersion": Schema.String,
            }),
          ),
        }),
      ),
    }),
  ),
);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = decode(line);
  log(method);
  if (id === undefined || label === "slow") {
    continue;
  }
  if (!params) {
    throw new Error("Expected MCP parameters");
  }
  let result;
  if (!legacy && params._meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") {
    throw new Error("Missing MCP protocol version");
  }
  if (method === "initialize" && legacy) {
    if (params.protocolVersion !== legacy) {
      throw new Error("Unexpected protocol");
    }
    result = {
      protocolVersion: label === "mismatch" ? "2025-03-26" : legacy,
      capabilities: { tools: {} },
      serverInfo: { name: label, version: "1" },
    };
  } else if (method === "server/discover") {
    result = {
      ...hint,
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      _meta: {
        "io.modelcontextprotocol/serverInfo": {
          name: label,
          version: "1",
          description: "Search " + label,
        },
      },
    };
  } else if (method === "tools/list") {
    if (label === "empty") {
      result = { ...hint, ttlMs: 0, tools: [] };
    } else if (params.cursor === "more") {
      result = { ...hint, tools: [tool(label === "duplicate" ? "bash" : "list.open")] };
    } else {
      const tools = [tool("bash"), tool("list-issues")];
      if (label === "calls") {
        tools.push(tool("then"), tool("toJSON"), tool("echo"));
      }
      if (label === "issues") {
        tools.push(...Array.from({ length: 31 }, (_, i) => tool("item_" + i)));
        if (existsSync("changed")) {
          tools.push(tool("new"));
        }
      }
      result = { ...hint, tools, nextCursor: "more" };
    }
  } else if (method === "tools/call") {
    const query = params.arguments?.query;
    if (label === "join" && params.name === "list-issues") {
      while (!existsSync("release")) {
        await delay(5);
      }
      const issues = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
        readFileSync("issues.json", "utf8"),
      );
      result = {
        content: [{ type: "text", text: "raw issue payload" }],
        structuredContent: { issues },
      };
    } else if (query === "wait") {
      continue;
    } else if (query === "large") {
      result = { content: [{ type: "text", text: "z".repeat(1024 * 1024) }] };
    } else if (query === "disconnect") {
      process.stdout.end();
      continue;
    } else if (query === "protocol") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32_602, message: "private server diagnostic" },
        }) + "\n",
      );
      continue;
    } else {
      result = {
        content: [
          { type: "text", text: "private fallback" },
          { type: "image", mimeType: "image/png", data: "AQID" },
        ],
        structuredContent: { name: params.name, query, server: label },
        _meta: { "test/trace": "private trace" },
        ...(query === "failure" && { isError: true }),
      };
    }
  } else {
    throw new Error("Unexpected request");
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
log("closed");
