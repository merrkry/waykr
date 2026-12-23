import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, rmdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createModels, fauxAssistantMessage as reply, fauxProvider } from "@earendil-works/pi-ai";
import { openLocalHost } from "#agent/host.js";
import { connect, SessionError, SignInRequiredError } from "waykr/client";
import { openHost } from "waykr";

const root = process.argv[2]!;
const cli = fileURLToPath(import.meta.resolve("#waykr/cli.js"));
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

if (process.argv[3]) {
  const client = await connect({ socket: process.argv[3] });
  const session = await client.createSession();
  console.log(session.sessionId);
  await new Promise<never>(() => {});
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

async function collect<A>(stream: AsyncIterable<A>) {
  const values = [];
  for await (const item of stream) {
    values.push(item);
  }
  return values;
}

async function history() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  await using host = await openLocalHost({ dataDir }, models);
  await using session = await host.createSession({ model: faux.getModel(), cwd: root });
  faux.setResponses(Array.from({ length: 10 }, () => reply("offline reply")));
  for (let i = 0; i < 10; i++) {
    assert.equal((await session.run([{ type: "text", text: "hello " + i }])).reason, "completed");
  }
  return { id: session.sessionId, events: await collect(session.transcript()) };
}

async function disconnect(socket: string) {
  const child = spawn(process.execPath, [import.meta.filename, root, socket], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  let id;
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert.ok(typeof value === "string");
    id = value;
    await assert.rejects(embedded.resumeSession(id), /already active/);
  } finally {
    lines.close();
    child.kill("SIGKILL");
    await exited;
  }
  // The server may not have received EOF yet.
  for (let attempt = 0; ; attempt++) {
    try {
      const session = await embedded.resumeSession(id);
      await session.close();
      return;
    } catch (error) {
      if (!(error instanceof SessionError && error.code === "busy" && attempt < 100)) {
        throw error;
      }
      await delay(10);
    }
  }
}

async function shared() {
  await using server = await start();
  const { socket, pid } = server;
  assert.equal((await lstat(join(root, "waykr"))).mode & 0o777, 0o700);
  assert.ok(socket.startsWith(join(root, "waykr") + "/"));
  await using first = await connect({ socket, configPath, dataDir });
  await using second = await connect({ socket });
  assert.equal(first.status.pid, pid);
  assert.deepEqual(first.status.resourceUsage, embedded.resourceUsage());
  assert.equal(first.status.resourceUsage?.reservedSlotInUse, false);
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
  await assert.rejects(first.resumeSession("bad"), { code: "notFound" });
  await assert.rejects(first.createSession({ cwd: "" }), /working directory/);
  const unsupported = { cwd: root, inference: { apiKey: "private" } };
  await assert.rejects(first.createSession(unsupported), {
    message: "Invalid remote session settings",
  });
  await assert.rejects(first.createSession({ auth: { type: "chatgpt" } }), SignInRequiredError);
  await assert.rejects(first.createSession({ model: { provider: "unknown", id: "unknown" } }), {
    code: "unknownModel",
  });

  const agent = await first.createSession();
  assert.equal(agent.cwd, process.cwd());
  const id = agent.sessionId;
  await assert.rejects(second.resumeSession(id), { code: "busy" });
  await assert.rejects(embedded.resumeSession(id), { code: "busy" });
  await Promise.all([agent.close(), agent.close()]);
  const reopened = await first.resumeSession(id, { cwd: "." });
  await assert.rejects(collect(agent.transcript()), { code: "notFound" });
  await agent.close();
  assert.deepEqual(await collect(reopened.transcript()), []);
  await assert.rejects(second.resumeSession(id), { code: "busy" });

  const saved = await history();
  const other = await second.resumeSession(saved.id);
  assert.equal(other.cwd, root);
  assert.equal(saved.events.length, 20);
  // Fork a live session over IPC at an earlier completed turn while the original stays active.
  await assert.rejects(first.forkSession("missing"), { code: "notFound" });
  await assert.rejects(first.forkSession(id), { code: "invalidForkPoint" });
  await assert.rejects(first.forkSession(saved.id, { throughSequence: 999 }), RangeError);
  await assert.rejects(first.forkSession(saved.id, { throughSequence: -1 }), RangeError);
  const forked = await first.forkSession(saved.id, { throughSequence: 3 });
  assert.notEqual(forked.sessionId, saved.id);
  assert.equal(forked.cwd, root);
  assert.deepEqual(await collect(forked.transcript()), saved.events.slice(0, 2));
  await assert.rejects(first.deleteSession(forked.sessionId), { code: "busy" });
  await forked.close();
  await first.deleteSession(forked.sessionId);
  await assert.rejects(first.resumeSession(forked.sessionId), { code: "notFound" });
  // Embedded host forkSession works identically and supports default latest turn.
  const embeddedFork = await embedded.forkSession(saved.id);
  assert.notEqual(embeddedFork.sessionId, saved.id);
  assert.deepEqual(await collect(embeddedFork.transcript()), saved.events);
  await embeddedFork.close();
  await embedded.deleteSession(embeddedFork.sessionId);
  for await (const event of other.transcript()) {
    assert.deepEqual(event, saved.events[0]);
    // Leave the replay suspended until a separate request on this socket finishes.
    await delay(50);
    await Promise.race([
      second.listSessions(),
      delay(1000, undefined, { ref: false }).then(() => assert.fail("stalled behind replay")),
    ]);
    break;
  }
  await first.close();
  await reopened.close();
  await using resumed = await second.resumeSession(id);
  assert.equal(resumed.cwd, process.cwd());
  await disconnect(socket);
  assert.deepEqual(await collect(other.transcript()), saved.events);
  await assert.rejects(embedded.resumeSession(saved.id), { code: "busy" });
  await other.close();
  await resumed.close();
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
  await assert.rejects(connect({ socket: wrong }), /protocol 10.*protocol 99/);
} finally {
  other.close();
}
console.log(runtime);
