import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { Schema } from "effect";
import type { Tool } from "./contract.js";

const [, , config, name] = process.argv;
if (!config || !name) {
  throw new Error("Missing MCP configuration");
}
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Private file written from a typed Tool by the runner.
const tools = Object.entries(JSON.parse(readFileSync(config, "utf8")) as Record<string, Tool>);
function mark(event: string) {
  appendFileSync("events", JSON.stringify({ name: event, at: Date.now() }) + "\n");
}

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Number),
      method: Schema.String,
      params: Schema.optionalKey(
        Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          arguments: Schema.optionalKey(Schema.JsonObject),
        }),
      ),
    }),
  ),
);
const hint = { ttlMs: 60_000, cacheScope: "private" };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = decode(line);
  if (id === undefined) {
    continue;
  }
  let result;
  if (method === "server/discover") {
    result = {
      ...hint,
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name, version: "1" } },
    };
  } else if (method === "tools/list") {
    result = {
      ...hint,
      tools: [...new Map(tools.map(([, tool]) => [tool.name, tool])).values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: {
          type: "object",
          properties: Object.fromEntries(
            Object.keys(tool.input).map((k) => [k, { type: "string" }]),
          ),
          required: Object.keys(tool.input),
          additionalProperties: false,
        },
      })),
    };
  } else if (method === "tools/call") {
    const found = tools.find(
      ([, tool]) =>
        params?.name === tool.name && isDeepStrictEqual(params.arguments ?? {}, tool.input),
    );
    if (!found) {
      mark("invalid:" + name);
      result = {
        isError: true,
        content: [
          { type: "text", text: "No match. Check the tool arguments and resource identifier." },
        ],
      };
    } else {
      const [key, tool] = found;
      mark("call:" + key);
      if (tool.fault === "stalled") {
        mark("stalled:" + key);
        continue;
      }
      // Keep accepting other requests while this lookup is in flight.
      const respond = () => {
        if (tool.fault === "failed") {
          mark("failed:" + key);
        }
        mark("result:" + key);
        const response =
          tool.fault === "failed"
            ? { error: { code: -32_603, message: "Lookup failed" } }
            : { result: tool.result };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...response }) + "\n");
      };
      if (tool.delayMs) {
        setTimeout(respond, tool.delayMs);
      } else {
        respond();
      }
      continue;
    }
  } else {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32_601, message: "Unsupported method" },
      }) + "\n",
    );
    continue;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
