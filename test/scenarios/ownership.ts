import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { openHost } from "../../src/index.js";

const root = process.argv[2];
assert.ok(root);
const dataDir = join(root, "data");
const settings = { model: { provider: "openai", id: "gpt-5.2" } };

async function hold() {
  await using host = await openHost({ dataDir });
  await using session = await host.createSession(settings);
  const completed = await session.run("no model", { timeoutMs: 0 });
  await session.run("wait for crash", {
    onEvent(event) {
      if (event.type === "run_start") {
        console.log([session.sessionId, completed.runId, event.runId].join(" "));
        return new Promise<never>(() => {});
      }
    },
    timeoutMs: 15_000,
  });
}

async function compete(root: string) {
  const other = process.versions.bun ? "node" : "bun";
  const child = spawn(other, [import.meta.filename, root, "hold"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert.ok(typeof value === "string");
    const [sessionId, completed, running] = value.split(" ");
    assert.ok(sessionId && completed && running);
    const alias = join(root, "alias");
    await symlink(dataDir, alias, "dir");
    await using host = await openHost({ dataDir: alias });
    await assert.rejects(host.resumeSession(sessionId, settings), /Session already active/);
    await using independent = await host.createSession(settings);
    assert.equal((await independent.run("other", { timeoutMs: 0 })).reason, "timeout");
    assert.ok(child.kill("SIGKILL"));
    await exited;
    await using recovered = await host.resumeSession(sessionId, settings);
    assert.equal((await recovered.getRun(completed))?.reason, "timeout");
    assert.equal((await recovered.getRun(running))?.reason, "interrupted");
    assert.deepEqual(await recovered.getRequests(running), []);
    await using second = await openHost({ dataDir });
    await assert.rejects(second.resumeSession(sessionId, settings), /Session already active/);
    await recovered.close();
    await using resumed = await second.resumeSession(sessionId, settings);
    assert.equal((await resumed.run("continue", { timeoutMs: 0 })).reason, "timeout");
  } finally {
    lines.close();
    if (!child.killed) {
      child.kill("SIGKILL");
    }
    await exited;
  }
}
if (process.argv[3] === "hold") {
  await hold();
} else {
  await compete(root);
  console.log(process.versions.bun ? "bun" : "node");
}
