import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/pi-ai";
import { response } from "./response.js";
import { openLocalHost } from "#agent/host.js";
import { configSchema, openHost, userPaths } from "waykr";

const root = process.argv[2];
assert.ok(root);
const home = join(root, "home");
const cwd = join(home, "repo");
const dataDir = join(root, "data", "waykr");
const configPath = join(root, "config", "waykr", "config.jsonc");
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.XDG_DATA_HOME = join(root, "data");

assert.deepEqual(await userPaths(), { dataDir });
const missing = await userPaths({ configPath: "absent.jsonc" });
assert.deepEqual(missing, { dataDir, configPath: resolve("absent.jsonc") });
await assert.rejects(openHost(missing), /NotFound.*absent.jsonc/);
await assert.rejects(stat(dataDir), { code: "ENOENT" });
await mkdir(join(root, "config", "waykr"), { recursive: true });
await writeFile(configPath, '{"version":1,"apiKey":"private-value"}');
assert.deepEqual(await userPaths({ dataDir: "custom" }), {
  dataDir: resolve("custom"),
  configPath,
});
assert.deepEqual(await userPaths(), { dataDir, configPath });
await using isolated = await openHost();
await assert.rejects(isolated.createSession(), /Select a model/);
assert.equal(configSchema().additionalProperties, false);

for (const [input, field] of [
  ['{"version":1,"apiKey":"private-value"}', /apiKey/],
  ['{"version":1,"auth":{"type":"chatgpt","token":"private-value"}}', /auth.*token/],
  ['{"version":1,"auth":{"type":"chatgpt","account":0}}', /auth.*account/],
  ['{"version":1,"auth":{"type":"api-key","account":1}}', /auth.*account/],
  ['{"version":1,"hostLimits":{"activeVmBytes":1024}}', /hostLimits.*activeVmBytes/],
  ['{"version":1,"hostLimits":{"replyBytes":0}}', /hostLimits.*replyBytes/],
  ['{"version":1,"hostLimits":{"unknown":4}}', /hostLimits.*unknown/],
  ['{"version":2}', /version/],
  ['{"version":1,\n}', /line 2, column 1/],
  ['{"version":1,"discovery":{"skills":"private-value"}}', /discovery.*skills/],
  ['{"version":1,"limits":{"maxRunning":0}}', /limits.*maxRunning/],
  ['{"version":1,"limits":{"reservedSlotTimeoutMs":0}}', /limits.*reservedSlotTimeoutMs/],
  ['{"version":1,"model":{"id":"m","provider":"p","endpoint":"private-value"}}', /model.*endpoint/],
] as const) {
  await writeFile(configPath, input);
  await assert.rejects(openHost({ dataDir, configPath }), (error: Error) => {
    assert.ok(error.message.includes(configPath));
    assert.match(error.message, field);
    assert.doesNotMatch(error.message, /private-value/);
    return true;
  });
}
await assert.rejects(stat(dataDir), { code: "ENOENT" });

const faux = fauxProvider({ models: [{ id: "one" }, { id: "two" }] });
const models = createModels();
models.setProvider(faux.provider);
const provider = faux.provider.id;
await mkdir(join(cwd, ".agents", "skills", "sample"), { recursive: true });
await writeFile(
  join(cwd, ".agents", "skills", "sample", "SKILL.md"),
  "---\ndescription: Skill from config\n---\n",
);
await writeFile(join(cwd, "AGENTS.md"), "Guidance from config");
await writeFile(
  configPath,
  `{
  // Host defaults
  "version": 1,
  "model": {"provider": "${provider}", "id": "one"},
  "discovery": {"agentsMd":true, /* optional */ "skills":true}
}`,
);
await using host = await openLocalHost(await userPaths(), models);
await writeFile(configPath, "invalid after open");
const session = await host.createSession({ cwd });
function echo({ messages }: Context) {
  const initial = messages[0];
  assert.ok(initial?.role === "system");
  return reply(getSystemMessageText(initial));
}
faux.setResponses([echo, echo]);
const first = await session.run("first");
assert.equal(first.reason, "completed");
assert.equal(first.model, "one");
assert.match(first.text, /Guidance from config[\s\S]*Skill from config/);
await session.close();
await using resumed = await host.resumeSession(session.sessionId, {
  cwd,
  model: { provider, id: "two" },
  discovery: { agentsMd: false },
});
const next = await resumed.run("next");
assert.equal(next.reason, "completed");
assert.equal(next.model, "two");
assert.match(next.text, /Skill from config/);
assert.doesNotMatch(next.text, /Guidance from config/);
assert.ok((await stat(join(dataDir, "history.db"))).isFile());

// Both a detached session and a newly opened session charge the same host.
await writeFile(
  configPath,
  JSON.stringify({
    version: 1,
    model: { provider: "openai", id: "gpt-5.2" },
    hostLimits: { historyBytes: 4, resultBytes: 1 },
  }),
);
await using bounded = await openHost({ configPath, hostLimits: { resultBytes: 4 } });
const empty = bounded.resourceUsage();
async function runTool() {
  let calls = 0;
  const agent = await bounded.createSession({
    limits: { historyBytes: 1024, resultBytes: 1024 },
    inference: {
      apiKey: "test",
      fetch: async () => response(++calls === 1 ? 'text("test");return 1234' : undefined),
    },
  });
  assert.equal((await agent.run("one")).reason, "completed");
  assert.equal(calls, 2);
  assert.deepEqual(bounded.resourceUsage(), { ...empty, historyBytes: 4, resultBytes: 4 });
  return agent;
}
const original = await runTool();
await original.detach();
const other = await runTool();
await other.close();
assert.deepEqual(bounded.resourceUsage(), empty);
await (await bounded.attachSession(original.sessionId)).close();
assert.deepEqual(bounded.resourceUsage(), empty);

process.env.XDG_CONFIG_HOME = "relative";
process.env.XDG_DATA_HOME = "";
if (process.platform === "linux") {
  assert.deepEqual(await userPaths(), { dataDir: join(home, ".local", "share", "waykr") });
}
console.log(process.versions.bun ? "bun" : "node");
