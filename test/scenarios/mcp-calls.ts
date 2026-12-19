import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Effect, FileSystem, Schedule } from "effect";
import type { Schema } from "effect";
import { json } from "../../src/execution/result.js";
import { makeHarness } from "../../src/harness/agent.js";
import { platform } from "../../src/platform.js";

const faux = fauxProvider({ models: [{ id: "mcp" }] });
const models = createModels();
models.setProvider(faux.provider);
const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const server = {
    transport: "stdio" as const,
    executable: "node",
    args: [fileURLToPath(new URL("./mcp-server.js", import.meta.url))],
    cwd: dir,
    env: { WAYKR_SERVER: "calls" },
    description: "Test tools",
  };
  const legacy = (name: string, protocolVersion: "2025-11-25" | "2025-06-18") => ({
    ...server,
    protocolVersion,
    env: { WAYKR_SERVER: name, WAYKR_LEGACY: protocolVersion },
  });
  const log = fs.readFileString(dir + "/calls.log");
  const calls = Effect.map(log, (text) => text.split("tools/call").length - 1);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const h = yield* makeHarness({
        model: faux.getModel(),
        models,
        mcpServers: {
          search: server,
          nov: legacy("nov", "2025-11-25"),
          jun: legacy("jun", "2025-06-18"),
          mismatch: legacy("mismatch", "2025-11-25"),
          "git.hub": { ...server, env: { WAYKR_SERVER: "other" } },
          then: { ...server, timeoutMs: 1500, env: { WAYKR_SERVER: "reserved" } },
        },
      });
      const check = Effect.fnUntraced(function* (code: string, expected: Schema.Json) {
        const id = yield* h.runtime.evaluate({ code });
        assert.deepEqual(yield* h.runtime.result(id), {
          status: "succeeded",
          value: json(expected),
        });
      });
      yield* check(
        `const obj = await Promise.resolve(mcp.search)
      const failures = await Promise.all([mcp.wrong.echo(),mcp.search.unknown(),mcp.search.echo([]),mcp.search.echo(null),mcp.search.echo({},{})].map(p=>p.then(()=>false,()=>true)))
      return [JSON.stringify(obj), typeof obj.then, typeof obj.toJSON, typeof mcp.then, failures]`,
        ["{}", "undefined", "undefined", "undefined", [true, true, true, true, true]],
      );
      assert.equal(yield* calls, 0);
      for (const name of ["nov", "jun"]) {
        yield* check(
          `const reply=await mcp.${name}.bash({query:"ok"}); return (await reply.json()).structuredContent`,
          {
            name: "bash",
            query: "ok",
            server: name,
          },
        );
      }
      yield* check(
        'return (await mcpCatalog.tools("mismatch")).error',
        "MCP discovery failed: UnsupportedError",
      );
      yield* check('return (await mcp.search.echo({query:"failure"})).json()', {
        isError: true,
        content: [
          { type: "text", text: "private fallback" },
          { type: "image", mimeType: "image/png", data: "AQID" },
        ],
        structuredContent: { name: "echo", query: "failure", server: "calls" },
        _meta: { "test/trace": "private trace" },
      });
      yield* check(
        `const detail=await mcpCatalog.describe("git.hub","list.open")
      const data=async p=>(await (await p).json()).structuredContent
      const {servers} = await mcpCatalog.servers()
      return [detail.call, detail.returns.includes("reply.json()"), (await mcpCatalog.describe("search","then")).call, servers.find(s=>s.name==="git.hub").search,
        (await data(mcp["git.hub"]["list.open"]())),
        (await data(mcp("then","bash",{}))),
        (await data(mcp("search","then"))).name,
        (await data(mcp("search","toJSON"))).name]`,
        [
          'mcp["git.hub"]["list.open"](toolInput)',
          true,
          'mcp("search", "then", toolInput)',
          'mcpCatalog.search("what you need", {server: "git.hub"})',
          { name: "list.open", server: "other" },
          { name: "bash", server: "reserved" },
          "then",
          "toJSON",
        ],
      );
      yield* check(
        'return mcp.search.echo({query:"protocol"}).catch(e=>[e.name,e.message.includes("private")])',
        ["McpProtocolError", false],
      );

      const before = yield* calls;
      yield* check(
        'return mcp.search.echo({query:"disconnect"}).catch(e=>e.name)',
        "McpTransportError",
      );
      assert.equal(yield* calls, before + 1);
      yield* check(
        "const r=await mcp.search.echo(); return (await r.json()).structuredContent.name",
        "echo",
      );
      assert.equal(yield* calls, before + 2);
      assert.equal((yield* log).split("server/discover").length - 1, 2);

      yield* check('return mcp("then","bash",{query:"wait"}).catch(e=>e.name)', "McpTimeoutError");
      yield* check('return mcp.search.echo({query:"large"}).catch(e=>e.name)', "McpLimitError");
      assert.equal(yield* calls, before + 3);
      let observed: unknown;
      faux.setResponses([
        reply(
          fauxToolCall("exec", {
            code: 'const r=await mcp.search.echo({query:"selected"}); return (await r.json()).structuredContent.query',
            waitMs: 3000,
          }),
          { stopReason: "toolUse" },
        ),
        (ctx) => {
          observed = ctx.messages.filter((m) => m.role === "toolResult");
          return reply("ok");
        },
      ]);
      assert.equal((yield* Effect.promise(() => h.run("fetch"))).reason, "completed");
      assert.match(JSON.stringify(observed), /selected/);
      assert.doesNotMatch(JSON.stringify(observed), /private trace|private fallback|AQID/);
      const session = yield* h.store.open(h.sessionId);
      const stored = session.context.entries
        .map((e) => e.message)
        .filter((m) => m.role === "toolResult");
      assert.deepEqual(stored, observed);

      const waiting = yield* calls;
      faux.setResponses([
        reply(
          fauxToolCall("exec", { code: 'return mcp.search.echo({query:"wait"})', waitMs: 30_000 }),
          { stopReason: "toolUse" },
        ),
      ]);
      const run = h.run("wait");
      yield* calls.pipe(
        Effect.repeat({ until: (n) => n === waiting + 1, schedule: Schedule.spaced(5) }),
        Effect.timeout(3000),
      );
      h.abort();
      const response = yield* Effect.promise(() => run);
      assert.equal(response.reason, "aborted");
      const running = (yield* h.runtime.list()).find((e) => e.status === "running");
      assert.ok(running);
      assert.doesNotMatch(yield* log, /notifications\/cancelled/);
      yield* h.runtime.cancel(running.id);
      assert.deepEqual(yield* h.runtime.result(running.id), { status: "cancelled" });
      yield* check(
        "const r=await mcp.search.echo(); return (await r.json()).structuredContent.name",
        "echo",
      );
      assert.match(yield* log, /notifications\/cancelled/);
      assert.equal(yield* calls, waiting + 2);
      const last = yield* h.runtime.evaluate({ code: 'return mcp.search.echo({query:"wait"})' });
      yield* calls.pipe(
        Effect.repeat({ until: (n) => n === waiting + 3, schedule: Schedule.spaced(5) }),
        Effect.timeout(3000),
      );
      assert.equal((yield* h.runtime.observe(last)).status, "running");
    }),
  );
  assert.match(yield* log, /notifications\/cancelled\nclosed\n$/);
  assert.match(yield* fs.readFileString(dir + "/reserved.log"), /notifications\/cancelled/);
  for (const name of ["nov", "jun"]) {
    assert.equal(
      yield* fs.readFileString(dir + "/" + name + ".log"),
      "initialize\nnotifications/initialized\ntools/list\ntools/list\ntools/call\nclosed\n",
    );
  }
  assert.equal(yield* fs.readFileString(dir + "/mismatch.log"), "initialize\nclosed\n");
});
await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
