import assert from "node:assert/strict";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import { openLocalHost } from "../../src/host.js";
import { openHost } from "../../src/index.js";

const root = process.argv[2];
assert.ok(root);
const dataDir = join(root, "store");
const cwd = join(root, "repo");
const child = join(cwd, "app");
const moved = join(root, "moved");
await mkdir(child, { recursive: true });
await writeFile(join(cwd, "AGENTS.md"), "Original location");
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const settings = { model: faux.getModel(), discovery: { agentsMd: true } };
const host = await openLocalHost({ dataDir }, models);
assert.deepEqual(await host.listSessions(), { sessions: [] });
await assert.rejects(
  host.createSession({ ...settings, cwd: join(cwd, "AGENTS.md") }),
  /working directory/,
);
assert.deepEqual(await host.listSessions(), { sessions: [] });
const first = await host.createSession({ ...settings, cwd });
const second = await host.createSession({ ...settings, cwd });
const third = await host.createSession({ ...settings, cwd: child });
assert.equal((await host.listSessions()).sessions.length, 3);

// Force a tie across page boundaries, independent of clock resolution.
{
  using db = new DatabaseSync(join(dataDir, "history.db"));
  db.exec("UPDATE session_catalog SET updated_at = 1");
}
await using reader = await openHost({ dataDir });
const all = (await reader.listSessions({ cwd })).sessions;
assert.deepEqual(
  all.map((s) => s.sessionId),
  [first.sessionId, second.sessionId].sort().reverse(),
);
assert.equal((await reader.listSessions({ cwd: child })).sessions[0]?.sessionId, third.sessionId);
const page = await reader.listSessions({ cwd: child + "/..", limit: 1 });
assert.deepEqual(page.sessions, all.slice(0, 1));
assert.ok(page.nextCursor);
const last = await reader.listSessions({ cwd, limit: 1, cursor: page.nextCursor });
assert.deepEqual(last, { sessions: all.slice(1) });
for (const limit of [0, -1, 0.1, 101]) {
  await assert.rejects(reader.listSessions({ limit }), /page size/);
}
for (const cursor of ["", "{}", '[0,"not-a-session"]']) {
  await assert.rejects(reader.listSessions({ cursor }), /Invalid session cursor/);
}

faux.setResponses([reply("hello")]);
const result = await first.run("first turn");
assert.equal(result.reason, "completed");
const latest = (await reader.listSessions({ limit: 1 })).sessions[0];
assert.ok(latest && latest.updatedAt >= result.startedAt);
assert.equal(latest.sessionId, first.sessionId);
await host.close();

await using reopened = await openLocalHost({ dataDir }, models);
await using resumed = await reopened.resumeSession(first.sessionId, settings);
assert.equal(resumed.cwd, cwd);
assert.deepEqual((await reader.listSessions()).sessions[0], latest);
await resumed.close();
await assert.rejects(
  reopened.resumeSession(first.sessionId, {
    ...settings,
    cwd: child,
    limits: { maxRunning: 0 },
  }),
  /Invalid maxRunning/,
);
assert.deepEqual((await reader.listSessions()).sessions[0], latest);
await rename(cwd, moved);
await assert.rejects(reopened.resumeSession(first.sessionId, settings), /NotFound/);
assert.deepEqual((await reader.listSessions()).sessions[0], latest);
await writeFile(join(moved, "AGENTS.md"), "New location");
await using relocated = await reopened.resumeSession(first.sessionId, { ...settings, cwd: moved });
assert.equal(relocated.cwd, moved);
assert.deepEqual(
  (await reader.listSessions({ cwd })).sessions.map((s) => s.sessionId),
  [second.sessionId],
);
assert.equal((await reader.listSessions({ cwd: moved })).sessions[0]?.sessionId, first.sessionId);
faux.setResponses([
  ({ messages }) => {
    const initial = messages[0];
    assert.ok(initial?.role === "system");
    return reply(getSystemMessageText(initial));
  },
]);
const next = await relocated.run("next turn");
assert.equal(next.reason, "completed");
assert.match(next.text, /New location/);
assert.doesNotMatch(next.text, /Original location/);
await relocated.close();
await using again = await reopened.resumeSession(first.sessionId, settings);
assert.equal(again.cwd, moved);
console.log(process.versions.bun ? "bun" : "node");
