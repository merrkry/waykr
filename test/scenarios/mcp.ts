import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { makeLocalEnvironment } from "#agent/environment.js";
import { json } from "#agent/execution/result.js";
import type { McpServer } from "waykr";
import { runScenario, testHarness } from "./setup.js";

const faux = fauxProvider({ models: [{ id: "mcp" }] });
const models = createModels();
models.setProvider(faux.provider);
const options = { model: faux.getModel(), models };
const server = (name: string): Extract<McpServer, { transport: "stdio" }> => ({
  transport: "stdio",
  executable: "node",
  args: [fileURLToPath(new URL("./mcp-server.js", import.meta.url))],
  cwd: "servers",
  env: { WAYKR_SERVER: name, PRIVATE: "hidden-value" },
});
const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(dir + "/servers");
  const environment = yield* makeLocalEnvironment(dir);
  const log = (name: string) => fs.readFileString(dir + "/servers/" + name + ".log");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const h = yield* testHarness({
        ...options,
        environment,
        mcpServers: {
          issues: { ...server("issues"), description: "Issue tracker" },
          "git.hub": server("github"),
          empty: server("empty"),
          slow: { ...server("slow"), timeoutMs: 30_000 },
          duplicate: { ...server("duplicate"), description: "Duplicate names" },
          missing: {
            ...server("missing"),
            executable: "unavailable-private-command",
            description: "Unavailable",
          },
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
        `const {servers} = await mcpCatalog.servers()
      return [servers.map(s => s.name), servers.find(s => s.name === "slow").status, typeof mcp]`,
        [["duplicate", "empty", "git.hub", "issues", "missing", "slow"], "pending", "function"],
      );
      yield* check(`return (await mcpCatalog.tools("empty")).tools`, []);
      yield* check(`return (await mcpCatalog.tools("empty")).tools`, []);
      assert.match(yield* log("empty"), /tools\/list\ntools\/list\n$/);
      yield* check(`return (await mcpCatalog.tools("missing")).status`, "unavailable");
      yield* check(`return (await mcpCatalog.tools("duplicate")).error`, "Ambiguous MCP tool name");
      yield* check(`return (await mcpCatalog.describe("unknown","bash")).status`, "unconfigured");
      yield* check(
        `return (await mcpCatalog.describe("git.hub","list.open")).tool.description`,
        "github",
      );
      yield* check(`return (await api("execution")).includes("McpJob")`, true);
      yield* check(
        `const docs = await Promise.all(["mcp", "mcpCatalog.search", "McpReply.json", "CallToolResult.structuredContent", "mcp.issues.bash"].map(name=>api(name)))
        return [docs.every(d=>typeof d==="string"),docs[1].includes("mcpCatalog.search("),
          docs[2].includes("Promise<CallToolResult>"),docs[3].includes("structuredContent"),
          docs[4].includes("No matching")]`,
        [true, true, true, true, true],
      );
      yield* check(
        `return Promise.all([
          api(["mcp", "issues"]), api("mcp", {refresh:true}),
          mcpCatalog.search(" ", {server:"issues"}), mcpCatalog.tools("issues", {limit:1}),
        ].map(request=>request.then(()=>false,()=>true)))`,
        [true, true, true, true],
      );
      yield* check(
        `const {tools,unsearched} = await mcpCatalog.search("bash")
        return [tools.map(t=>[t.server,t.name]),unsearched.map(s=>[s.name,s.status])]`,
        [
          [["git.hub", "bash"]],
          [
            ["duplicate", "unavailable"],
            ["empty", "expired"],
            ["issues", "configured"],
            ["missing", "unavailable"],
            ["slow", "pending"],
          ],
        ],
      );
      assert.equal(yield* fs.exists(dir + "/servers/issues.log"), false);
      yield* check(
        `const {tools,describe}=await mcpCatalog.tools("git.hub")
        const open=tools.find(t=>t.name==="list.open")
        return [open.inputSchema.properties.query.type,open.call,describe]`,
        [
          "string",
          'mcp["git.hub"]["list.open"](toolInput)',
          'mcpCatalog.describe("git.hub", tool.name)',
        ],
      );
      yield* check(
        `const {tools}=await mcpCatalog.search("manifestRef",{server:"issues"})
        const hit=tools[0]
        return [hit.server,hit.name,hit.required,hit.describe,hit.call]`,
        [
          "issues",
          "lookup.batch",
          ["manifestRef"],
          'mcpCatalog.describe("issues", "lookup.batch")',
          'mcp.issues["lookup.batch"](toolInput)',
        ],
      );
      yield* check(
        `const {tools}=await mcpCatalog.search("bash")
        return tools.map(t=>[t.server,t.name]).sort()`,
        [
          ["git.hub", "bash"],
          ["issues", "bash"],
        ],
      );
      yield* check(
        `const results = await mcpCatalog.search("oversized", {server:"issues"})
        const {server,name} = results.tools[0]
        const detail = await mcpCatalog.describe(server, name)
        return [results.compact, results.truncated, detail.tool.name === name]`,
        [true, true, true],
      );
      yield* check(
        `const [a,b] = await Promise.all([mcpCatalog.describe("issues","bash"),mcpCatalog.describe("git.hub","bash")])
      return [a.tool.description,b.tool.description,a.tool.inputSchema.properties.query.type,a.tool.outputSchema.type,
        (await mcpCatalog.describe("issues","Bash")).status, (await api("bash")).includes("declare function bash")]`,
        ["issues", "github", "string", "object", "unknown tool", true],
      );
      assert.equal(yield* log("issues"), "server/discover\ntools/list\ntools/list\n");
      yield* fs.writeFileString(dir + "/servers/changed", "");
      yield* check(
        `const first = await mcpCatalog.tools("issues", undefined)
        const names = first.tools.map(t=>t.name)
        let page=first
        while(page.nextCursor) {
          page=await mcpCatalog.tools("issues", {cursor:page.nextCursor})
          names.push(...page.tools.map(t=>t.name))
        }
        const invalid = await mcpCatalog.tools("git.hub", {cursor:first.nextCursor}).then(()=>false,()=>true)
        await Promise.all([mcpCatalog.tools("issues", {refresh:true}), mcpCatalog.tools("issues", {refresh:true})])
        const expired = await mcpCatalog.tools("issues", {cursor:first.nextCursor}).then(()=>false,()=>true)
        return [first.count,first.search.includes("mcpCatalog.search"),"inputSchema" in first.tools[0],
          names.length,new Set(names).size,names.slice(-2),invalid,expired,
          (await mcpCatalog.describe("issues","new")).status,
          (await mcpCatalog.search("new", {server:"issues"})).tools[0].name]`,
        [104, true, false, 104, 104, ["lookup.batch", "list.open"], true, true, "ready", "new"],
      );
      assert.equal(
        yield* log("issues"),
        "server/discover\ntools/list\ntools/list\ntools/list\ntools/list\n",
      );
      let prompt = "";
      faux.setResponses(
        Array.from({ length: 2 }, () => (context) => {
          prompt = JSON.stringify(context.messages);
          const description = getCurrentTools(context.messages)[0]!.description;
          assert.match(description, /mcpCatalog[\s\S]*inputSchema/);
          assert.match(description, /execution\(id\)\.result\(\)/);
          assert.match(description, /execution\(id: number\).*McpJob/);
          assert.match(description, /kind: .*"mcp".*server\?.*tool\?/);
          assert.match(description, /content:McpBlock\[\]/);
          assert.doesNotMatch(description, /mcp\.tracker\.|mcp\.issues\.|item_30/);
          return reply("ok");
        }),
      );
      for (const input of ["first", "second"]) {
        assert.equal((yield* Effect.promise(() => h.run(input))).reason, "completed");
        assert.equal(prompt.split("Configured MCP servers").length, 2);
        assert.match(prompt, /Search github/);
        assert.match(prompt, /Issue tracker/);
        assert.match(prompt, /Configured MCP servers.*mcpCatalog.search/);
        assert.doesNotMatch(
          prompt,
          /hidden-value|unavailable-private-command|mcp-server.js|item_30/,
        );
      }
      const session = yield* h.store.open(h.sessionId);
      assert.equal(
        session.context.entries.filter(
          ({ message }) => message.role === "system" && message.sections?.mcp,
        ).length,
        1,
      );
      const other = yield* testHarness({ ...options, store: h.store, sessionId: h.sessionId });
      faux.setResponses([
        (context) => {
          prompt = JSON.stringify(context.messages);
          assert.doesNotMatch(
            getCurrentTools(context.messages)[0]!.description,
            /mcpCatalog|McpJob|McpBlock/,
          );
          return reply("ok");
        },
      ]);
      assert.equal((yield* Effect.promise(() => other.run("reopen"))).reason, "completed");
      assert.match(prompt, /No MCP servers are configured/);
      const id = yield* other.runtime.evaluate({
        code: `return [typeof mcp, typeof mcpCatalog, (await api()).includes("McpReply"),
          (await api("execution")).includes("McpJob")]`,
      });
      assert.deepEqual(yield* other.runtime.result(id), {
        status: "succeeded",
        value: json(["undefined", "undefined", false, false]),
      });
      const aliases = Array.from({ length: 32 }, (_, i) => "service_" + String(i).padStart(2, "0"));
      const many = yield* testHarness({
        ...options,
        environment,
        mcpServers: Object.fromEntries(
          aliases.map((name) => [name, { ...server(name), description: "配送".repeat(80) }]),
        ),
      });
      faux.setResponses([
        (context) => {
          const notice = context.messages.find(
            (message) =>
              message.role === "user" &&
              typeof message.content === "string" &&
              message.content.includes("Configured MCP servers"),
          );
          assert.ok(notice && typeof notice.content === "string");
          assert.ok(Buffer.byteLength(notice.content) <= 2048);
          assert.match(notice.content, /mcpCatalog\.search/);
          for (const alias of aliases) {
            assert.ok(notice.content.includes(alias));
          }
          return reply("ok");
        },
      ]);
      assert.equal((yield* Effect.promise(() => many.run("list services"))).reason, "completed");
      assert.equal(yield* fs.exists(dir + "/servers/service_00.log"), false);
    }),
  );
  for (const name of ["issues", "github", "empty", "slow", "duplicate"]) {
    const calls = yield* log(name);
    assert.doesNotMatch(calls, /tools\/call/);
    assert.match(calls, /closed\n$/);
  }
});
await runScenario(scenario);
