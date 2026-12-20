import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { connect as native } from "../../src/client.js";
import {
  cli,
  config,
  connect,
  cwd,
  dataDir,
  first,
  preload,
  restart,
  runtime,
} from "./acp-contract.js";

const socket = join(cwd, "server.sock");
const flags = ["--server", "server.sock"];
await chmod(cwd, 0o700);

function refuse(...args: Array<string>) {
  const result = spawnSync(process.execPath, [cli, "acp", ...flags, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 3000,
    env: {
      ...process.env,
      XDG_DATA_HOME: join(cwd, "unused"),
      XDG_CONFIG_HOME: join(cwd, "unused"),
    },
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  return result.stderr;
}

async function start() {
  const server = spawn(
    runtime === "bun" ? "node" : "bun",
    [
      runtime === "bun" ? "--import" : "--preload",
      preload,
      cli,
      "server",
      "--socket",
      socket,
      "--data-dir",
      dataDir,
      "--config",
      config,
    ],
    {
      cwd,
      stdio: ["ignore", "inherit", "pipe"],
      env: { ...process.env, OPENAI_API_KEY: "sk-placeholder" },
    },
  );
  const exit = once(server, "exit");
  const lines = createInterface({ input: server.stderr });
  const firstLine = (await lines[Symbol.asyncIterator]().next()).value;
  if (!firstLine?.includes("listening")) {
    server.kill();
    throw new Error("Could not start server: " + firstLine);
  }
  async function stop() {
    if (!server.killed) {
      server.kill();
    }
    await exit;
    lines.close();
  }
  return { stop, [Symbol.asyncDispose]: stop };
}

assert.match(refuse(), /No Waykr server/);
assert.match(refuse("--standalone"), /either --standalone or --server/);
await assert.rejects(lstat(socket), { code: "ENOENT" });

{
  await using _server = await start();
  assert.match(refuse("--data-dir", "unused"), /data directory does not match/);
  assert.match(refuse("--config", "unused.jsonc"), /configuration does not match/);
  const saved = await first(...flags);
  await restart(saved, ...flags);
  await assert.rejects(lstat(join(cwd, "unused")), { code: "ENOENT" });

  await using client = await native({ socket });
  await using held = await client.createSession({ cwd });
  const submission = await held.submit("block-here");
  let id;
  {
    await using peer = await connect(...flags);
    const session = await peer.agent.request("session/new", { cwd });
    id = session.sessionId;
    await peer.prompt(id, "block-here");
  }
  await using reopened = await client.resumeSession(id);
  assert.equal(reopened.sessionId, id);
  assert.equal((await held.getRun(submission.runId))?.reason, "running");
  await held.abort();
  assert.equal((await submission.completion)?.reason, "aborted");
}

await writeFile(
  config,
  JSON.stringify({
    version: 1,
    model: { provider: "openai", id: "gpt-5.2" },
    discovery: { agentsMd: false },
  }),
);
{
  await using server = await start();
  // Only the server's startup configuration applies, even if the file changes.
  await writeFile(config, "invalid config");
  await using peer = await connect(...flags);
  const { sessionId } = await peer.agent.request("session/new", { cwd });
  await peer.prompt(sessionId, "check discovery");
  await peer.wait(sessionId, "end_turn");
  assert.match(JSON.stringify(peer.history(sessionId)), /missing/);
  await peer.prompt(sessionId, "block-here");
  await server.stop();
  await peer.expectDisconnect();
}
console.log(runtime);
