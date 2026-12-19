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
import { makeLocalEnvironment } from "../../src/environment.js";
import { json } from "../../src/execution/result.js";
import { makeHarness } from "../../src/harness/agent.js";
import type { McpServer } from "../../src/index.js";
import { platform } from "../../src/platform.js";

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
      const h = yield* makeHarness({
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
        `const {servers} = await api("mcp")
      return [servers.map(s => s.name), servers.find(s => s.name === "slow").status, typeof mcp]`,
        [["duplicate", "empty", "git.hub", "issues", "missing", "slow"], "pending", "function"],
      );
      yield* check(`return (await api("mcp.empty")).tools`, []);
      yield* check(`return (await api("mcp.empty")).tools`, []);
      assert.match(yield* log("empty"), /tools\/list\ntools\/list\n$/);
      yield* check(`return (await api("mcp.missing")).status`, "unavailable");
      yield* check(`return (await api("mcp.duplicate")).error`, "Ambiguous MCP tool name");
      yield* check(`return (await api("mcp.unknown.bash")).status`, "unconfigured");
      yield* check(
        `return (await api(["mcp", "git.hub", "list.open"])).tool.description`,
        "github",
      );
      yield* check(`return (await api("mcp.issues")).tools.length`, 32);
      yield* check(
        `const [a,b] = await Promise.all([api("mcp.issues.bash"),api(["mcp","git.hub","bash"])])
      return [a.tool.description,b.tool.description,a.tool.inputSchema.properties.query.type,a.tool.outputSchema.type,
        (await api("mcp.issues.Bash")).status, (await api("bash")).includes("declare function bash")]`,
        ["issues", "github", "string", "object", "unknown tool", true],
      );
      assert.equal(yield* log("issues"), "server/discover\ntools/list\ntools/list\n");
      yield* fs.writeFileString(dir + "/servers/changed", "");
      yield* check(
        `const {nextCursor} = await api("mcp.issues")
      const page = await api("mcp.issues", {cursor: nextCursor})
      await Promise.all([api("mcp.issues", {refresh:true}), api("mcp.issues", {refresh:true})])
      const expired = await api("mcp.issues", {cursor:nextCursor}).then(()=>false,()=>true)
      return [page.tools.map(t=>t.name), expired, (await api("mcp.issues.new")).status]`,
        [["item_30", "list.open"], true, "ready"],
      );
      assert.equal(
        yield* log("issues"),
        "server/discover\ntools/list\ntools/list\ntools/list\ntools/list\n",
      );
      let prompt = "";
      faux.setResponses(
        Array.from({ length: 2 }, () => (context) => {
          prompt = JSON.stringify(context.messages);
          assert.match(getCurrentTools(context.messages)[0]!.description, /MCP tool discovery/);
          return reply("ok");
        }),
      );
      for (const input of ["first", "second"]) {
        assert.equal((yield* Effect.promise(() => h.run(input))).reason, "completed");
        assert.equal(prompt.split("Configured MCP servers").length, 2);
        assert.match(prompt, /Search github/);
        assert.match(prompt, /Issue tracker/);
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
      const other = yield* makeHarness({ ...options, store: h.store, sessionId: h.sessionId });
      faux.setResponses([
        (context) => {
          prompt = JSON.stringify(context.messages);
          assert.doesNotMatch(
            getCurrentTools(context.messages)[0]!.description,
            /MCP tool discovery/,
          );
          return reply("ok");
        },
      ]);
      assert.equal((yield* Effect.promise(() => other.run("reopen"))).reason, "completed");
      assert.match(prompt, /No MCP servers are configured/);
      const id = yield* other.runtime.evaluate({ code: 'return api("mcp")' });
      assert.deepEqual(yield* other.runtime.result(id), {
        status: "succeeded",
        value: json({ servers: [] }),
      });
    }),
  );
  for (const name of ["issues", "github", "empty", "slow", "duplicate"]) {
    const calls = yield* log(name);
    assert.doesNotMatch(calls, /tools\/call/);
    assert.match(calls, /closed\n$/);
  }
});
await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
