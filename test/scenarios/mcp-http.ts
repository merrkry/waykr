import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Effect, Schema } from "effect";
import { json } from "#agent/execution/result.js";
import { configure } from "#agent/mcp/client.js";
import { runScenario, testHarness } from "./setup.js";

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Number),
      method: Schema.String,
      params: Schema.optionalKey(
        Schema.Struct({
          protocolVersion: Schema.optionalKey(Schema.String),
          _meta: Schema.optionalKey(Schema.JsonObject),
          arguments: Schema.optionalKey(Schema.JsonObject),
        }),
      ),
    }),
  ),
);
const modern = "2026-07-28";
const sessions = new Map<string, string>();
const closed: Array<string> = [];
const writes: Array<string> = [];
const november: Array<string> = [];
let serial = 0;
async function handle(req: IncomingMessage, res: ServerResponse) {
  const version = req.url!.slice(1);
  const headers = req.headers;
  assert.equal(headers.authorization, "Bearer private-value");
  assert.equal(headers["mcp-protocol-version"], version);
  assert.equal(headers["mcp-session-id"], sessions.get(version));
  if (req.method === "DELETE") {
    assert.ok(sessions.has(version));
    closed.push(sessions.get(version)!);
    sessions.delete(version);
    res.writeHead(204).end();
    return;
  }
  assert.equal(req.method, "POST");
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    body += chunk;
  }
  const { id, method, params } = decode(body);
  if (version === "2025-11-25") {
    november.push(method);
  }
  if (version === modern) {
    assert.equal(params?._meta?.["io.modelcontextprotocol/protocolVersion"], modern);
    assert.equal(headers["mcp-method"], method);
  } else {
    assert.equal(headers["mcp-method"], undefined);
    assert.equal(sessions.has(version), method !== "initialize");
  }
  const hint = version === modern ? { ttlMs: 60_000, cacheScope: "private" } : {};
  const send = (result: unknown, sse = false) => {
    const data = JSON.stringify({ jsonrpc: "2.0", id, result });
    res.setHeader("Content-Type", sse ? "text/event-stream" : "application/json");
    res.end(sse ? "data: " + data + "\n\n" : data);
  };
  if (method === "initialize") {
    assert.equal(params?.protocolVersion, version);
    const session = "session-" + ++serial;
    sessions.set(version, session);
    res.setHeader("Mcp-Session-Id", session);
    send({
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: { name: "legacy", version: "1" },
    });
  } else if (method === "notifications/initialized") {
    res.writeHead(202).end();
  } else if (method === "server/discover") {
    send({ ...hint, supportedVersions: [modern], capabilities: { tools: {} } });
  } else if (method === "tools/list") {
    send(
      {
        ...hint,
        tools: [
          {
            name: "write",
            inputSchema: {
              type: "object",
              properties: { key: { type: "string", "x-mcp-header": "Key" } },
            },
          },
        ],
      },
      true,
    );
  } else {
    assert.equal(method, "tools/call");
    const key = params?.arguments?.key;
    assert.equal(typeof key, "string");
    assert.equal(headers["mcp-name"], version === modern ? "write" : undefined);
    assert.equal(headers["mcp-param-key"], version === modern ? key : undefined);
    writes.push(String(key));
    if (key === "expire") {
      sessions.delete(version);
      res.writeHead(404).end();
    } else if (key === "redirect") {
      res.writeHead(307, { Location: "/unreachable" }).end();
    } else if (key === "lost") {
      res.destroy();
    } else if (key === "attachment") {
      send(
        {
          content: [{ type: "audio", mimeType: "audio/wav", data: "AQID" }],
          structuredContent: { key },
        },
        true,
      );
    } else if (key === "denied") {
      res.writeHead(403, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32_000, message: "private diagnostic" },
        }),
      );
    } else {
      send({ content: [{ type: "text", text: key }] }, version === modern);
    }
  }
}
const server = createServer((req, res) => {
  void handle(req, res);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port + "/";
const endpoint = (protocolVersion?: "2025-11-25" | "2025-06-18") => ({
  transport: "http" as const,
  url: base + (protocolVersion ?? modern),
  headers: { Authorization: "Bearer private-value" },
  ...(protocolVersion && { protocolVersion }),
});
const faux = fauxProvider({ models: [{ id: "http" }] });
const models = createModels();
models.setProvider(faux.provider);
const scenario = Effect.gen(function* () {
  for (const invalid of [
    { url: "file:///tmp/x" },
    { url: "https://user:private@example.com" },
    { url: base + "#fragment" },
    { protocolVersion: "2025-03-26" },
    { maxMessageBytes: 0 },
    { maxMessageBytes: 8 * 1024 * 1024 + 1 },
    { executable: "node" },
    { headers: { "MCP-Name": "x" } },
    { headers: { Authorization: "a", authorization: "b" } },
    { headers: { "a b": "x" } },
  ]) {
    const error = yield* Effect.flip(configure({ ...endpoint(), ...invalid }, String));
    assert.equal(error.message, "Invalid MCP server configuration");
  }
  const h = yield* testHarness({
    model: faux.getModel(),
    models,
    mcpServers: { current: endpoint(), nov: endpoint("2025-11-25"), jun: endpoint("2025-06-18") },
  });
  const check = Effect.fnUntraced(function* (code: string, expected: Schema.Json) {
    const id = yield* h.runtime.evaluate({ code });
    assert.deepEqual(yield* h.runtime.result(id), { status: "succeeded", value: json(expected) });
  });
  yield* check(`return JSON.stringify(await mcpCatalog.servers()).includes("private")`, false);
  for (const name of ["current", "nov", "jun"]) {
    yield* check(
      `const r=await (await mcp.${name}.write({key:"${name}"})).result(); return (await r.json()).content[0].text`,
      name,
    );
  }
  yield* check(
    `
    const r=await (await mcp.current.write({key:"attachment"})).result()
    const {parts}=await r.source.content.reader().read()
    return [[...await parts[0].reference.source.bytes()],(await r.json()).structuredContent]
  `,
    [[1, 2, 3], { key: "attachment" }],
  );
  yield* check(
    `return (await mcp.nov.write({key:"expire"})).result().catch(e=>e.cause.name)`,
    "McpClosedError",
  );
  assert.equal(serial, 2);
  yield* check(
    `const r=await (await mcp.nov.write({key:"again"})).result(); return (await r.json()).content[0].text`,
    "again",
  );
  assert.equal(serial, 3);
  yield* check(
    `return (await mcp.current.write({key:"denied"})).result().catch(e=>[e.cause.name,e.cause.message.includes("403"),e.cause.message.includes("private")])`,
    ["McpHttpError", true, false],
  );
  for (const key of ["redirect", "lost"]) {
    yield* check(
      `return (await mcp.current.write({key:"${key}"})).result().catch(e=>e.cause.name)`,
      "McpTransportError",
    );
  }
  assert.deepEqual(writes, [
    "current",
    "nov",
    "jun",
    "attachment",
    "expire",
    "again",
    "denied",
    "redirect",
    "lost",
  ]);
  const handshake = ["initialize", "notifications/initialized", "tools/list"];
  assert.deepEqual(november, [
    ...handshake,
    "tools/call",
    "tools/call",
    ...handshake,
    "tools/call",
  ]);
});
try {
  await runScenario(scenario);
  assert.equal(sessions.size, 0);
  assert.equal(closed.length, 2);
} finally {
  server.close();
  server.closeAllConnections();
}
