import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import type { Models, Context } from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { openLocalHost } from "#agent/host.js";
import { platform } from "@waykr/agent/platform";
import { openSessionStore } from "#agent/session/store.js";

const root = process.argv[2];
assert.ok(root);
const home = join(root, "home");
assert.equal(homedir(), home);
const org = join(home, "work");
const repo = join(org, "repo");
const cwd = join(repo, "app");
const global = join(home, ".agents");
const database = join(root, "history.db");

async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}
async function skill(dir: string, fields: string, allow?: boolean) {
  const path = join(dir, "SKILL.md");
  await write(path, `---\n${fields}\n---\nBody only visible on demand`);
  if (allow !== undefined) {
    await write(join(dir, "agents/openai.yaml"), `policy:\n  allow_implicit_invocation: ${allow}`);
  }
  return path;
}

await write(join(root, "AGENTS.md"), "Above home");
await write(join(global, "AGENTS.md"), "Global");
await write(join(home, "AGENTS.md"), "Home");
await write(join(org, "AGENTS.md"), "Organization");
await write(join(repo, ".git"), "gitdir: elsewhere");
await symlink(join(org, "AGENTS.md"), join(repo, "AGENTS.md"));
await write(join(cwd, "AGENTS.md"), "Local");
const tools = join(cwd, ".agents/skills");
const shared = join(global, "skills");
const user = await skill(join(shared, "user"), "description: User skill");
await skill(join(shared, "test"), "description: Shadowed");
await skill(join(shared, "release"), "description: Also shadowed");
await skill(join(tools, "release"), "description: Hidden\ndisable-model-invocation: true", true);
await skill(join(tools, "manual"), "description: Manual\ndisable-model-invocation: false", false);
await skill(join(tools, ".hidden"), "description: Hidden");
await skill(join(tools, "node_modules/foo"), "description: Dependency");
const test = await skill(
  join(tools, "group/check"),
  "name: test\ndescription: >-\n  Run\n  tests",
  true,
);
await skill(join(dirname(test), "examples/demo"), "description: Example");
await symlink(tools, join(tools, "group/cycle"));
await skill(join(root, "linked"), "name: org\ndescription: Shared");
const link = join(org, ".agents/skills/link");
await mkdir(dirname(link), { recursive: true });
await symlink(join(root, "linked"), link);
await symlink(join(root, "linked"), join(shared, "alias"));

const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const requests: Array<Context> = [];
const streamSimple: Models["streamSimple"] = (model, context, options) => {
  requests.push(context);
  return models.streamSimple(model, context, options);
};
await using host = await openLocalHost(
  { dataDir: root },
  { getModel: () => faux.getModel(), streamSimple },
);
const options = { cwd, model: faux.getModel(), discovery: { agentsMd: true, skills: true } };
function prompt() {
  const { messages } = requests.at(-1)!;
  const first = messages[0];
  assert.ok(first?.role === "system");
  return getSystemMessageText(first);
}

const agent = await host.createSession({ ...options, systemPrompt: "Base" });
const { sessionId } = agent;
const input = "Use $test /skill:test";
const code = `return file(${JSON.stringify(test)}).text()`;
faux.setResponses([
  reply(fauxToolCall("exec", { code }), { stopReason: "toolUse" }),
  reply("done"),
]);
const first = await agent.run(input);
assert.equal(first.reason, "completed");
const initial = prompt();
assert.match(initial, /^Base[\s\S]*Global[\s\S]*Home[\s\S]*Organization[\s\S]*Local/);
assert.equal(initial.match(/Organization/g)?.length, 1);
assert.doesNotMatch(initial, /Above home/);
assert.ok(initial.includes(join(cwd, "AGENTS.md")));
assert.match(initial, /## Skills\n+.*read.*SKILL\.md/);
assert.deepEqual(initial.slice(initial.indexOf("## Skills")).match(/^- .+$/gm), [
  `- org: Shared (${link}/SKILL.md)`,
  `- test: Run tests (${test})`,
  `- user: User skill (${user})`,
]);
assert.deepEqual(
  requests[0]!.messages.map((m) => m.role),
  ["system", "user"],
);
assert.equal(requests[0]!.messages[1]!.content, input);
assert.doesNotMatch(JSON.stringify(requests[0]), /Body only visible/);
assert.match(JSON.stringify(requests[1]!.messages.at(-1)), /Body only visible/);

await write(join(cwd, "AGENTS.md"), "Updated");
const refreshed = initial.replace("Local", "Updated").replace("Run tests", "New description");
faux.setResponses([
  reply([], { stopReason: "error", errorMessage: "prompt is too long" }),
  async () => {
    await skill(dirname(test), "name: test\ndescription: New description");
    return reply("Previous work");
  },
  reply("ok"),
]);
const next = await agent.run("continue");
assert.equal(next.compactions, 1);
assert.doesNotMatch(JSON.stringify(requests.at(-2)), /## Skills/);
assert.deepEqual(requests.at(-3)!.messages[0], requests[0]!.messages[0]);
assert.equal(prompt(), refreshed);
await agent.close();

const child = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* openSessionStore(database);
      const restored = yield* store.open(sessionId);
      assert.ok(restored.context.initial);
      assert.equal(getSystemMessageText(restored.context.initial), refreshed);
      const earlier = yield* store.open(yield* store.fork(sessionId, first.throughSequence));
      assert.ok(earlier.context.initial);
      assert.equal(getSystemMessageText(earlier.context.initial), initial);
      return yield* store.fork(sessionId);
    }).pipe(Effect.provide(platform)),
  ),
);
await write(join(cwd, "AGENTS.md"), "Reopened");
faux.setResponses([reply("ok"), reply("ok"), reply("ok"), reply("ok")]);
assert.equal((await host.listSessions({ cwd })).sessions.length, 3);
for (const id of [sessionId, child]) {
  await using reopened = await host.resumeSession(id, {
    model: options.model,
    discovery: options.discovery,
  });
  assert.equal(reopened.cwd, cwd);
  const result = await reopened.run("resume");
  assert.equal(result.reason, "completed");
  assert.equal(result.afterSequence, next.throughSequence + (id === child ? 2 : 1));
  assert.equal(prompt(), refreshed.replace("Updated", "Reopened"));
  assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages.slice(1)), /## Skills/);
}

await using disabled = await host.resumeSession(sessionId, { cwd, model: options.model });
await disabled.run("no discovery");
assert.equal(prompt(), "Base");

const outside = join(root, "home-other/app");
await write(join(root, "home-other/AGENTS.md"), "Outside parent");
await write(join(outside, "AGENTS.md"), "Outside cwd");
await using other = await host.createSession({ ...options, cwd: outside });
await other.run("outside");
assert.match(prompt(), /Global[\s\S]*Outside cwd[\s\S]*User skill/);
assert.doesNotMatch(prompt(), /Outside parent|Above home|Organization/);
faux.setResponses([reply("ok"), reply("ok")]);
await using guidance = await host.createSession({ ...options, discovery: { agentsMd: true } });
await using catalog = await host.createSession({ ...options, discovery: { skills: true } });
await guidance.run("instructions");
assert.match(prompt(), /Global[\s\S]*Reopened/);
assert.doesNotMatch(prompt(), /## Skills/);
await catalog.run("skills");
assert.match(prompt(), /## Skills/);
assert.doesNotMatch(prompt(), /Reopened|Organization/);
console.log(process.versions.bun ? "bun" : "node");
