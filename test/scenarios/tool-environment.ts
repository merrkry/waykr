import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openHost } from "waykr";
import type { DiagnosticRecord, ToolEnvironment } from "waykr";
import { response } from "./response.js";

const root = process.argv[2];
assert.ok(root);
const configPath = join(root, "config.jsonc");
const dataDir = join(root, "data");
const workspace = join(root, "workspace.txt");
const outside = join(root, "verifier.txt");
const pidFile = join(root, "pid");
const model = { provider: "openai", id: "gpt-5.2" };
await writeFile(configPath, JSON.stringify({ version: 1, model, discovery: { skills: true } }));
await writeFile(workspace, "🍎before");
await writeFile(outside, "host-only");
process.env.OPENCODE_API_KEY = "host-secret";
process.env.HTTP_PROXY = "host-proxy";

// Only these exact operations exist in this workspace. No model input is
// executed as host shell code or used to select a host path.
const edit = "*** Begin Patch\n*** Update File: task\n@@\n-🍎before\n+after\n*** End Patch";
const environment: ToolEnvironment = {
  cwd: "/virtual/work",
  launcher: {
    executable: "/bin/sh",
    env: { PATH: process.env.PATH!, MARK: "guest" },
    args({ executable, args, cwd }) {
      if (cwd === "/virtual/work" && executable === "bash" && args.join(" ") === "-c -- cat task") {
        return [
          "-c",
          'printf "%s:" "$MARK$OPENCODE_API_KEY$HTTP_PROXY"; cat "$1"',
          "read",
          workspace,
        ];
      }
      if (cwd === "sub" && executable === "copy" && !args.length) {
        return ["-c", 'printf "copied:"; cat'];
      }
      if (cwd === "/virtual/work" && executable === "wait-for-input") {
        return ["-c", 'echo $$ > "$1"; printf ready; read line', "wait", pidFile];
      }
      throw new Error("Denied command");
    },
  },
  async readFile(name, { offset, maxBytes, signal }) {
    if (name !== "task" && name !== "changing") {
      throw new Error("Denied file");
    }
    const bytes = await readFile(workspace, { signal });
    const data = bytes.subarray(offset, offset + Math.min(maxBytes, 3));
    const stamp = name === "changing" ? String(offset) : bytes.toString();
    return { data, stamp, eof: offset + data.length === bytes.length };
  },
  async patch(text, signal) {
    if (text !== edit) {
      throw new Error("Denied patch");
    }
    await writeFile(workspace, "after", { signal });
    return ["M task"];
  },
};

function script(code: string) {
  const requests: Array<string> = [];
  return {
    requests,
    inference: {
      apiKey: "test",
      fetch: async (_: unknown, init?: RequestInit) => {
        requests.push(String(init?.body));
        return response(requests.length === 1 ? '// @exec: {"waitMs":5000}\n' + code : undefined);
      },
    },
  };
}

await assert.rejects(
  openHost({ environment: { ...environment, cwd: "." } }),
  /Invalid tool environment/,
);
// A JavaScript caller passing a missing adapter must not get local tools.
// @ts-expect-error Explicit undefined is not a valid environment.
await assert.rejects(openHost({ environment: undefined }), /Expected a tool environment/);
const diagnostics: Array<DiagnosticRecord> = [];
const trialDir = join(root, "trial");
await using host = await openHost({
  trialDir,
  environment,
  configPath,
  dataDir,
  onDiagnostic(record) {
    diagnostics.push(record);
  },
});
const discovery = { skills: false };
await assert.rejects(host.createSession(), /local discovery/);
for (const options of [
  { cwd: root },
  { processEnv: {} },
  { mcpServers: { server: { transport: "stdio" as const, executable: "cat" } } },
]) {
  await assert.rejects(host.createSession({ discovery, ...options }), /Tool environments/);
}

const startJob = `
  const p = await connect(["wait-for-input"])
  await p.content.reader().read()
`;

async function checkCleanup(owner: { close(): Promise<void> }) {
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && process.kill(pid, 0));
  await owner.close();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

const check = script(`
  const reader = file("task").textReader()
  const prefix = await reader.read({maxBytes: 4})
  const changed = await file("changing").textReader().read().catch(e => e.message)
  const changes = await apply_patch(${JSON.stringify(edit)})
  const stale = await reader.read().catch(e => e.message)
  const shell = await bash("cat task")
  const copy = await spawn({runtime:"process", executable:"copy", cwd:"sub", stdin:file("task")})
  await Promise.all([shell.result(), copy.result()])
  ${startJob}
  const outside = ${JSON.stringify(outside)}
  const denied = await Promise.all([
    file(outside).text(), bash("cat " + outside),
    apply_patch("*** Begin Patch\\n*** Delete File: " + outside + "\\n*** End Patch")
  ].map(p => p.catch(e => e.message)))
  return [prefix, changed, changes, stale, await file("task").text(), await shell.output.text(),
    await copy.stdout.text(), denied]
`);
const session = await host.createSession({ discovery, inference: check.inference });
assert.equal(session.cwd, environment.cwd);
const result = await session.run("edit", {
  onEvent(event) {
    if (event.type === "tool_end") {
      session.steer("confirm the change");
    }
  },
});
assert.equal(result.reason, "completed", JSON.stringify(result));
assert.equal(result.requests, 2);
const second = check.requests[1]!;
const decode: (body: string) => { input: Array<{ type: string; output?: string }> } = JSON.parse;
const output = decode(second).input.find((item) => item.type === "custom_tool_call_output")?.output;
assert.ok(output);
assert.match(output, /"data":"🍎"/);
assert.match(
  output,
  /FileChanged",\["M task"\],".*FileChanged","after","guest:after","copied:after"/,
);
assert.match(output, /Denied file.*Denied command.*Denied patch/);
assert.match(second, /confirm the change/);
assert.doesNotMatch(second, /host-only|host-secret|host-proxy/);
assert.equal(await readFile(workspace, "utf8"), "after");
assert.equal(await readFile(outside, "utf8"), "host-only");
await checkCleanup(session);

// A request cap interrupts observation. Session jobs live until explicitly
// cancelled or the owner closes, including after a resume.
const pending = script(startJob + "return p.id");
const resumed = await host.resumeSession(session.sessionId, {
  discovery,
  inference: pending.inference,
});
const stopped = await resumed.run("wait", {
  onEvent(event) {
    if (event.type === "request_start" && event.request.index > 1) {
      resumed.abort(event.runId);
    }
  },
});
assert.equal(stopped.reason, "aborted");
assert.equal(pending.requests.length, 1);
assert.deepEqual(
  (await resumed.getRequests(stopped.runId)).map((r) => r.stopReason),
  ["toolUse", "aborted"],
);
assert.ok(
  (await resumed.executions()).some((job) => job.kind === "process" && job.status === "running"),
);
await checkCleanup(host);
assert.deepEqual(
  diagnostics.flatMap((record) =>
    record.type === "execution_end" && record.kind === "process" && record.status === "cancelled"
      ? [record.runId]
      : [],
  ),
  [result.runId, stopped.runId],
);

{
  using db = new DatabaseSync(join(trialDir, "history.db"), { readOnly: true });
  assert.deepEqual(
    db
      .prepare("SELECT record FROM diagnostics ORDER BY id")
      .all()
      .map((row) => row.record),
    diagnostics.map((record) => JSON.stringify(record)),
  );
}
await assert.rejects(openHost({ environment, dataDir, trialDir }), /exist/i);
await assert.rejects(openHost({ dataDir, trialDir }), /requires a tool environment/);
await using fresh = await openHost({ environment, dataDir });
assert.deepEqual((await fresh.listSessions()).sessions, []);
await using local = await openHost({ dataDir });
await assert.rejects(local.resumeSession(session.sessionId, { model }), /Unknown session/);
console.log(process.versions.bun ? "bun" : "node");
