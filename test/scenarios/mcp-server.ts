import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { Schema } from "effect";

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
      params: Schema.Struct({
        cursor: Schema.optionalKey(Schema.String),
        _meta: Schema.optionalKey(
          Schema.Struct({
            "io.modelcontextprotocol/protocolVersion": Schema.String,
          }),
        ),
      }),
    }),
  ),
);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = decode(line);
  log(method);
  if (id === undefined || label === "slow") {
    continue;
  }
  let result;
  if (params._meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") {
    throw new Error("Missing MCP protocol version");
  }
  if (method === "server/discover") {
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
      if (label === "issues") {
        tools.push(...Array.from({ length: 31 }, (_, i) => tool("item_" + i)));
        if (existsSync("changed")) {
          tools.push(tool("new"));
        }
      }
      result = { ...hint, tools, nextCursor: "more" };
    }
  } else {
    throw new Error("Unexpected request");
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
log("closed");
