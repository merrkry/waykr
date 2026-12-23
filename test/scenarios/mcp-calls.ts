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
import type { DiagnosticEvent } from "waykr";
import type { ExecutionTrace } from "#agent/execution/diagnostics.js";
import { json } from "#agent/execution/result.js";
import { runScenario, testHarness } from "./setup.js";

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
      const diagnostics: Array<DiagnosticEvent> = [];
      const activity: Array<ExecutionTrace> = [];
      const h = yield* testHarness({
        trace: (event) => activity.push(event),
        diagnose(event) {
          diagnostics.push(event);
        },
        model: faux.getModel(),
        models,
        limits: { maxQuickJS: 1, maxProcesses: 1, maxMcp: 1 },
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
      const failures = await Promise.all([mcp.wrong.echo(),mcp.search.unknown().then(j=>j.result()),mcp.search.echo([]),mcp.search.echo(null),mcp.search.echo({},{})].map(p=>p.then(()=>false,()=>true)))
      return [JSON.stringify(obj), typeof obj.then, typeof obj.toJSON, typeof mcp.then, failures]`,
        ["{}", "undefined", "undefined", "undefined", [true, true, true, true, true]],
      );
      assert.equal(yield* calls, 0);
      for (const name of ["nov", "jun"]) {
        yield* check(
          `const reply=await (await mcp.${name}.bash({query:"ok"})).result(); return (await reply.json()).structuredContent`,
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
      yield* check('return (await (await mcp.search.echo({query:"failure"})).result()).json()', {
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
      const data=async p=>(await (await (await p).result()).json()).structuredContent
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
        'return (await mcp.search.echo({query:"protocol"})).result().catch(e=>[e.cause.name,e.cause.message.includes("private")])',
        ["McpProtocolError", false],
      );

      const before = yield* calls;
      yield* check(
        'return (await mcp.search.echo({query:"disconnect"})).result().catch(e=>e.cause.name)',
        "McpTransportError",
      );
      assert.equal(yield* calls, before + 1);
      yield* check(
        "const r=await (await mcp.search.echo()).result(); return (await r.json()).structuredContent.name",
        "echo",
      );
      assert.equal(yield* calls, before + 2);
      assert.equal((yield* log).split("server/discover").length - 1, 2);

      yield* check(
        'return (await mcp("then","bash",{query:"wait"})).result().catch(e=>e.cause.name)',
        "McpTimeoutError",
      );
      yield* check(
        'return (await mcp.search.echo({query:"large"})).result().catch(e=>e.cause.name)',
        "McpLimitError",
      );
      assert.equal(yield* calls, before + 3);
      let observed: unknown;
      faux.setResponses([
        reply(
          fauxToolCall("exec", {
            code: 'const r=await (await mcp.search.echo({query:"selected"})).result(); return (await r.json()).structuredContent.query',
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

      faux.setResponses([
        reply(
          fauxToolCall("exec", {
            code: 'await (await mcp.search.echo({query:"failure"})).result(); return (await mcp.search.echo({query:"protocol"})).result()',
            waitMs: 3000,
          }),
          { stopReason: "toolUse" },
        ),
        reply("handled"),
      ]);
      const failed = yield* Effect.promise(() => h.run("private prompt"));
      assert.equal(failed.reason, "completed");
      const failedCall = diagnostics.find(
        (event) =>
          event.type === "execution_end" &&
          event.runId === failed.runId &&
          event.kind === "mcp" &&
          event.status === "failed",
      );
      assert.ok(failedCall && failedCall.type === "execution_end");
      assert.ok(
        activity.some(
          (event) =>
            event.type === "read" &&
            event.source === "result" &&
            event.id === failedCall.executionId &&
            event.caller === failedCall.parentId,
        ),
      );
      const ends = diagnostics.flatMap((event) =>
        event.type === "execution_end" && event.runId === failed.runId
          ? [[event.kind, event.status, event.mcpIsError]]
          : [],
      );
      assert.deepEqual(ends, [
        ["mcp", "succeeded", true],
        ["mcp", "failed", undefined],
        ["quickjs", "failed", undefined],
      ]);
      assert.doesNotMatch(
        JSON.stringify(diagnostics),
        /echo|search|selected|protocol|private|AQID/,
      );

      const waiting = yield* calls;
      faux.setResponses([
        reply(
          fauxToolCall("exec", {
            code: 'return (await mcp.search.echo({query:"wait"})).result()',
            waitMs: 30_000,
          }),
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
      assert.equal(running.kind, "quickjs");
      const [child] = yield* h.runtime.children(running.id);
      assert.ok(child);
      assert.partialDeepStrictEqual(child, {
        kind: "mcp",
        server: "search",
        tool: "echo",
        status: "running",
      });
      yield* h.runtime.cancel(running.id);
      assert.deepEqual(yield* h.runtime.result(running.id), { status: "cancelled" });
      yield* h.runtime.release(running.id);
      assert.equal((yield* h.runtime.status(child.id)).status, "running");
      yield* h.runtime.cancel(child.id);
      assert.deepEqual(yield* h.runtime.result(child.id), { status: "cancelled" });
      const cancelled = diagnostics.flatMap((event) =>
        event.type === "execution_end" && event.status === "cancelled"
          ? [[event.runId, event.executionId, event.parentId]]
          : [],
      );
      assert.deepEqual(cancelled, [
        [response.runId, running.id, undefined],
        [response.runId, child.id, running.id],
      ]);
      yield* check(
        "const r=await (await mcp.search.echo()).result(); return (await r.json()).structuredContent.name",
        "echo",
      );
      assert.match(yield* log, /notifications\/cancelled/);
      assert.equal(yield* calls, waiting + 2);
      // Each backend can run at capacity while one script controls both.
      const parent = yield* h.runtime.evaluate({
        code: `
          await bash("cat",{stdin:{type:"interactive"}})
          await mcp.search.echo({query:"wait"})
          await mcp.search.echo({query:"queued"})
        `,
      });
      yield* calls.pipe(
        Effect.repeat({ until: (n) => n === waiting + 3, schedule: Schedule.spaced(5) }),
        Effect.timeout(3000),
      );
      const control = yield* h.runtime.evaluate({
        useReservedSlot: true,
        code: `
          const root=execution(${parent})
          await root.cancel({recursive:true})
          const children=await root.children()
          return Promise.all(children.map(async c=>[c.kind,(await execution(c.id).outcome()).status]))
        `,
      });
      assert.deepEqual(yield* h.runtime.result(control), {
        status: "succeeded",
        value: json([
          ["process", "cancelled"],
          ["mcp", "cancelled"],
        ]),
      });
      assert.equal((yield* h.runtime.result(parent)).status, "cancelled");
      assert.equal(yield* calls, waiting + 3);
      const last = yield* h.runtime.evaluate({
        code: 'await mcp.search.echo({query:"wait"})',
      });
      yield* calls.pipe(
        Effect.repeat({ until: (n) => n === waiting + 4, schedule: Schedule.spaced(5) }),
        Effect.timeout(3000),
      );
      assert.equal((yield* h.runtime.result(last)).status, "succeeded");
      assert.partialDeepStrictEqual(yield* h.runtime.children(last), [
        { kind: "mcp", status: "running" },
      ]);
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
await runScenario(scenario);
