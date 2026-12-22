import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { HostActivityEvent } from "@waykr/agent";
import { connect } from "waykr/client";

const cwd = process.argv[2]!;
const cli = fileURLToPath(import.meta.resolve("#waykr/cli.js"));
const preload = fileURLToPath(new URL("./acp-provider.js", import.meta.url));
const runtime = process.versions.bun ? "bun" : "node";
const socket = join(cwd, "server.sock");
const config = join(cwd, "config.jsonc");
const logFile = join(cwd, "activity.ndjson");

await chmod(cwd, 0o700);
await writeFile(
  config,
  JSON.stringify({ version: 1, model: { provider: "openai", id: "gpt-5.2" } }),
);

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
    cwd,
    "--config",
    config,
    "--log-file",
    logFile,
  ],
  {
    cwd,
    stdio: ["ignore", "inherit", "pipe"],
    env: { ...process.env, OPENAI_API_KEY: "sk-placeholder" },
  },
);
const exited = once(server, "exit");
const lines = createInterface({ input: server.stderr });

const parseActivity: (line: string) => HostActivityEvent = JSON.parse;
const parseObservation: (line: string) => { id: number; status: string } = JSON.parse;
const parsePair: (line: string) => { result: { value: [number, number] } } = JSON.parse;

async function readLogs(): Promise<Array<HostActivityEvent>> {
  const raw = await readFile(logFile, "utf8").catch(() => "");
  return raw.trim().split("\n").filter(Boolean).map(parseActivity);
}

async function waitForLog(
  predicate: (events: Array<HostActivityEvent>) => boolean,
  label: string,
  timeoutMs = 5000,
) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const events = await readLogs();
    if (predicate(events)) {
      return events;
    }
    if (performance.now() > deadline) {
      throw new Error("Timed out waiting for " + label + ": " + JSON.stringify(events));
    }
    await delay(20);
  }
}

try {
  assert.match((await lines[Symbol.asyncIterator]().next()).value ?? "", /listening/);

  let sessionId: string;
  let firstRunId: string;
  let parentId: number;
  {
    await using client = await connect({ socket });
    const session = await client.createSession({ cwd, onDisconnect: "detach" });
    sessionId = session.sessionId;
    const run = await session.run(
      '// @exec: {"label":"bg-parent","waitMs":0}\n// reattach-test\n' +
        'const gate = await bash("until test -f release; do sleep 0.02; done; printf TOP_SECRET_OUT");\n' +
        "await gate.result();\n" +
        'const child = await bash("printf CHILD_SECRET_VALUE", { label: "bg-child" });\n' +
        "await child.result();\n" +
        "return 42;",
    );
    assert.equal(run.reason, "completed");
    firstRunId = run.runId;
    const parsed = parseObservation(run.text);
    assert.equal(parsed.status, "running");
    parentId = parsed.id;
    // Disconnect completely: no client connected while work runs between runs.
  }

  // Trigger completion between runs with no client connected.
  await writeFile(join(cwd, "release"), "go");
  const betweenRuns = await waitForLog(
    (events) =>
      events.some(
        (e) =>
          e.type === "execution_finished" && e.label === "bg-parent" && e.status === "succeeded",
      ),
    "parent and child finishing between runs",
  );
  const childStarted = betweenRuns.find(
    (e) => e.type === "execution_started" && e.label === "bg-child",
  );
  const childFinished = betweenRuns.find(
    (e) => e.type === "execution_finished" && e.label === "bg-child",
  );
  assert.ok(childStarted && childFinished);
  assert.equal(childStarted.sessionId, sessionId);
  assert.equal(childStarted.parentId, parentId);
  assert.equal(childStarted.runId, firstRunId);
  assert.equal(childStarted.kind, "process");
  assert.equal(childFinished.status, "succeeded");
  assert.equal(childFinished.exitCode, 0);
  assert.equal(childFinished.runId, firstRunId);

  // Reattach and reuse the finished result in a new run, then cover cancellation and shutdown.
  {
    await using client = await connect({ socket });
    const session = await client.attachSession(sessionId, { onDisconnect: "detach" });
    const reuse = await session.run(
      `// @exec: {"waitMs":3000}\n// reattach-test\nreturn await execution(${parentId}).result()`,
    );
    assert.equal(reuse.reason, "completed");
    assert.match(reuse.text, /"value":42/);

    // Launch a long process to cancel explicitly and another to interrupt on server shutdown.
    const cancelRun = await session.run(
      '// @exec: {"waitMs":3000}\n// reattach-test\nconst a = await bash("sleep 60", { label: "to-cancel" }); const b = await bash("sleep 60", { label: "on-shutdown" }); return [a.id, b.id]',
    );
    assert.equal(cancelRun.reason, "completed");
    const ids = parsePair(cancelRun.text.split("\n").at(-1)!).result.value;
    assert.equal(await session.cancelExecution(ids[0]), true);
    await waitForLog(
      (events) =>
        events.some(
          (e) =>
            e.type === "execution_finished" && e.label === "to-cancel" && e.status === "cancelled",
        ),
      "cancelled execution",
    );
  }

  // Shut down the server while "on-shutdown" is still running.
  server.kill("SIGTERM");
  await exited;
  const finalRaw = await readFile(logFile, "utf8");
  const finalLogs = finalRaw.trim().split("\n").filter(Boolean).map(parseActivity);
  const shutdownEvent = finalLogs.find(
    (e) => e.type === "execution_finished" && e.label === "on-shutdown",
  );
  assert.ok(shutdownEvent);
  assert.equal(shutdownEvent.status, "cancelled");

  // Logs must never leak raw code, command output or provider credentials.
  assert.doesNotMatch(finalRaw, /TOP_SECRET_OUT|CHILD_SECRET_VALUE|sk-placeholder|printf/);
} finally {
  if (server.exitCode === null && !server.signalCode) {
    server.kill("SIGTERM");
    await exited;
  }
  lines.close();
}
console.log(runtime);
