import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import { Schema } from "effect";

const legacy = process.env["WAYKR_LEGACY"];
const label = process.env["WAYKR_SERVER"];
if (label === "environment") {
  const inherited = [
    "OPENROUTER_API_KEY",
    "OPENCODE_API_KEY",
    "WAYKR_SECRET",
    "TERM_PROGRAM",
  ].filter((key) => process.env[key] !== undefined);
  appendFileSync("environment.vars", JSON.stringify({ proxy: process.env.HTTP_PROXY, inherited }));
}
const log = (event: string) => appendFileSync(label + ".log", event + "\n");
const hint = { ttlMs: 60_000, cacheScope: "private" };
const tool = (name: string) => ({
  name,
  description: label,
  inputSchema:
    name === "lookup.batch"
      ? {
          type: "object",
          properties: { manifestRef: { type: "string", description: "Shipment reference" } },
          required: ["manifestRef"],
        }
      : { type: "object", properties: { query: { type: "string" } } },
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
      if (label === "media") {
        tools.push(tool("plot"), tool("source"), tool("then"));
      }
      if (label === "calls") {
        tools.push(tool("then"), tool("toJSON"), tool("echo"));
      }
      if (label === "issues") {
        tools.push(
          ...Array.from({ length: 90 }, (_, i) => tool("item_" + i)),
          ...Array.from({ length: 10 }, (_, i) => tool("oversized_" + "目录".repeat(165) + i)),
          tool("lookup.batch"),
        );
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
    } else if (label === "media" && query === "fields") {
      log(JSON.stringify(params.arguments));
      result = { content: [], structuredContent: { name: params.name, input: params.arguments } };
    } else if (label === "media" && query === "mixed") {
      result = {
        content: [
          { type: "text", text: "internal caption" },
          {
            type: "image",
            mimeType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          },
          { type: "text", text: "second caption" },
          {
            type: "image",
            mimeType: "image/gif",
            data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
          },
          { type: "audio", mimeType: "audio/wav", data: "AQID" },
          { type: "resource", resource: { uri: "test:notes", text: "notes 文" } },
          {
            type: "resource",
            resource: { uri: "test:bytes", mimeType: "application/octet-stream", blob: "AP8=" },
          },
          { type: "resource_link", name: "details", uri: "https://example.invalid/details" },
        ],
        structuredContent: { code: 37 },
        _meta: { trace: "private trace" },
      };
    } else if (label === "media" && query === "binary") {
      result = {
        content: [
          {
            type: "image",
            mimeType: "image/png",
            data: Buffer.alloc(1024 * 1024 + 1, 7).toString("base64"),
          },
        ],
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
