import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { openLocalHost } from "#agent/host.js";
import { defaultProcessEnv } from "waykr";

const root = process.argv[2]!;
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const code = `
  const p = await bash("waykr-probe > result")
  await p.result()
  if ((await mcpCatalog.servers()).servers.length) await mcpCatalog.tools("env")
`;
faux.setResponses(
  Array.from({ length: 6 }, () => ({ messages }) => {
    const last = messages.findLast((m) => m.role === "toolResult" || m.content === "inspect");
    return last?.role === "user"
      ? reply(fauxToolCall("exec", { code, waitMs: 5000 }), { stopReason: "toolUse" })
      : reply("done");
  }),
);

process.env.OPENROUTER_API_KEY = "host-only";
process.env.OPENCODE_API_KEY = "host-only";
process.env.WAYKR_SECRET = "host-only";
process.env.TERM_PROGRAM = "host-terminal";
const original = process.env.PATH;
assert.ok(original);
await using host = await openLocalHost({}, models);
const mcpServers = {
  env: {
    transport: "stdio" as const,
    executable: process.execPath,
    args: [fileURLToPath(new URL("./mcp-server.js", import.meta.url))],
    description: "Start on demand",
    env: { WAYKR_SERVER: "environment" },
  },
};
async function workspace(name: string) {
  const cwd = join(root, name);
  await mkdir(cwd);
  await writeFile(
    join(cwd, "waykr-probe"),
    `#!/bin/sh
if [ -n "$OPENROUTER_API_KEY$OPENCODE_API_KEY$WAYKR_SECRET$TERM_PROGRAM" ]; then exit 1; fi
printf '%s' "${name}|$HTTP_PROXY|$WAYKR_SERVER"
`,
    { mode: 0o700 },
  );
  return cwd;
}
const a = await workspace("a");
const b = await workspace("b");
process.env.PATH = a + ":" + original;
process.env.HTTP_PROXY = "http://a.invalid";
const first = host.createSession({ cwd: a, model, mcpServers });
const env = {
  ...defaultProcessEnv(),
  PATH: b + ":" + original,
  HTTP_PROXY: "http://b.invalid",
  WAYKR_SERVER: "shell",
};
const second = host.createSession({ cwd: b, model, mcpServers, processEnv: env });
env.HTTP_PROXY = "http://changed.invalid";
process.env.PATH = original;
process.env.HTTP_PROXY = "http://host.invalid";
const [left, right] = await Promise.all([first, second]);
const runs = await Promise.all([left.run("inspect"), right.run("inspect")]);
for (const run of runs) {
  assert.equal(run.reason, "completed");
  assert.equal(run.toolCalls, 1);
}
for (const [name, cwd, server] of [
  ["a", a, ""],
  ["b", b, "shell"],
] as const) {
  const proxy = "http://" + name + ".invalid";
  assert.equal(await readFile(join(cwd, "result"), "utf8"), name + "|" + proxy + "|" + server);
  assert.match(await readFile(join(cwd, "environment.log"), "utf8"), /^server\/discover/m);
  assert.equal(
    await readFile(join(cwd, "environment.vars"), "utf8"),
    JSON.stringify({ proxy, inherited: [] }),
  );
}
await left.close();
const resumed = await host.resumeSession(left.sessionId, {
  model,
  processEnv: { PATH: b + ":" + original },
});
assert.equal((await resumed.run("inspect")).reason, "completed");
assert.equal(await readFile(join(a, "result"), "utf8"), "b||");
console.log(process.versions.bun ? "bun" : "node");
