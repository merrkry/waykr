import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, rmdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { connect } from "../../src/client.js";
import { openHost } from "../../src/index.js";

const root = process.argv[2]!;
const cli = fileURLToPath(new URL("../../src/cli.js", import.meta.url));
const runtime = process.versions.bun ? "bun" : "node";
const dataDir = join(root, "data");
const configPath = join(root, "config.jsonc");
const env = {
  ...process.env,
  XDG_RUNTIME_DIR: root,
  XDG_DATA_HOME: join(root, "unused"),
  XDG_CONFIG_HOME: join(root, "unused"),
};
const flags = ["--data-dir", "data", "--config", "config.jsonc"];

function invoke(args: Array<string>, success = false) {
  const result = spawnSync(process.execPath, [cli, "server", ...args], {
    cwd: root,
    env,
    timeout: 4000,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status === 0, success, result.stdout + result.stderr);
  if (!success) {
    assert.equal(result.stdout, "");
  }
  return success ? result.stdout : result.stderr;
}

async function start(...args: Array<string>) {
  const cwd = join(root, "launch");
  await mkdir(cwd);
  const child = spawn(
    runtime === "bun" ? "node" : "bun",
    [cli, "server", "--data-dir", "../data", "--config", "../config.jsonc", ...args],
    {
      cwd,
      env,
      stdio: ["ignore", "inherit", "pipe"],
    },
  );
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stderr });
  const { value } = await lines[Symbol.asyncIterator]().next();
  const socket = typeof value === "string" && /^Waykr server listening on (.+)$/.exec(value)?.[1];
  if (!socket) {
    child.kill("SIGKILL");
    throw new Error("Server failed to start: " + String(value));
  }
  await rmdir(cwd);
  async function stop() {
    if (child.exitCode === null && !child.signalCode) {
      child.kill("SIGTERM");
    }
    await exit;
    lines.close();
  }
  return {
    socket,
    pid: child.pid,
    stop,
    async crash() {
      assert.ok(child.kill("SIGKILL"));
      await exit;
    },
    [Symbol.asyncDispose]: stop,
  };
}

await chmod(root, 0o700);
await writeFile(
  configPath,
  JSON.stringify({ version: 1, model: { provider: "openai", id: "gpt-5.2" } }),
);
assert.match(invoke(["status", ...flags]), /No Waykr server/);
await assert.rejects(lstat(join(root, "waykr")), { code: "ENOENT" });
await assert.rejects(lstat(dataDir), { code: "ENOENT" });

await using embedded = await openHost({ dataDir, configPath });
for (const cwd of [root, dataDir]) {
  const session = await embedded.createSession({ cwd });
  await session.close();
}

async function shared() {
  await using server = await start();
  const { socket, pid } = server;
  assert.equal((await lstat(join(root, "waykr"))).mode & 0o777, 0o700);
  assert.ok(socket.startsWith(join(root, "waykr") + "/"));
  await using first = await connect({ socket, configPath, dataDir });
  await using second = await connect({ socket });
  assert.equal(first.status.pid, pid);
  assert.equal(first.status.dataDir, dataDir);
  assert.equal(first.status.configPath, configPath);
  assert.deepEqual(JSON.parse(invoke(["status", ...flags], true)), first.status);
  assert.deepEqual(JSON.parse(invoke(["status", "--socket", socket], true)), first.status);
  await assert.rejects(connect({ socket, dataDir: root }), /data directory/);
  await assert.rejects(connect({ socket, configPath: root }), /configuration/);
  assert.match(invoke(flags), /already in use/);
  const page = await first.listSessions({ limit: 1 });
  assert.ok(page.nextCursor);
  assert.deepEqual(page, await embedded.listSessions({ limit: 1 }));
  assert.deepEqual(
    await second.listSessions({ cursor: page.nextCursor }),
    await embedded.listSessions({ cursor: page.nextCursor }),
  );
  await assert.rejects(first.listSessions({ cursor: "bad" }), /Invalid session cursor/);
  await assert.rejects(first.listSessions({ cwd: "" }), /working directory/);
  await assert.rejects(first.listSessions({ limit: 0 }), /page size/);
  await first.close();
  assert.deepEqual(
    await second.listSessions({ cwd: root }),
    await embedded.listSessions({ cwd: root }),
  );
  await server.stop();
  await assert.rejects(lstat(socket), { code: "ENOENT" });
  await assert.rejects(second.listSessions());
  await assert.rejects(connect({ socket }), /No Waykr server/);
  await using replacement = await start("--socket", socket);
  assert.notEqual(replacement.pid, pid);
  await assert.rejects(second.listSessions());
  await using fresh = await connect({ socket });
  assert.equal(fresh.status.pid, replacement.pid);
  await replacement.crash();
  await assert.rejects(fresh.listSessions());
  await assert.rejects(connect({ socket }), /handshake failed/);
  assert.match(invoke(["--socket", socket]), /already in use/);
  assert.ok((await lstat(socket)).isSocket());
}
await shared();

const busy = join(root, "occupied");
await writeFile(busy, "unrelated");
assert.match(invoke(["--socket", busy]), /already in use/);
assert.equal(await readFile(busy, "utf8"), "unrelated");
const alias = join(root, "alias");
await symlink(busy, alias);
await assert.rejects(connect({ socket: alias }), /Unix socket/);
await assert.rejects(connect({ socket: join(root, "x".repeat(120)) }), /too long/);
const sharedDir = join(root, "public");
await mkdir(sharedDir);
await chmod(sharedDir, 0o755);
assert.match(invoke(["--socket", join(sharedDir, "socket")]), /0700/);

const wrong = join(root, "wrong.sock");
const other = createServer((socket) => {
  socket.once("data", (chunk: Buffer) => {
    const request: unknown = JSON.parse(chunk.toString());
    assert.ok(request && typeof request === "object" && "id" in request);
    const { id } = request;
    const value = { name: "waykr", version: "0", protocol: 99, pid: process.pid, dataDir };
    socket.write(
      JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } }) + "\n",
    );
  });
});
other.listen(wrong);
await once(other, "listening");
try {
  await assert.rejects(connect({ socket: wrong }), /protocol 1.*protocol 99/);
} finally {
  other.close();
}
console.log(runtime);
