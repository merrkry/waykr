import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { createModels, fauxAssistantMessage as reply, fauxProvider } from "@earendil-works/pi-ai";
import { openLocalHost } from "#agent/host.js";
import type { RunEvent } from "waykr";
import { steering } from "./steering.js";

const dataDir = process.argv[2];
assert.ok(dataDir);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const settings = { model: faux.getModel() };
await using host = await openLocalHost({ dataDir }, models);
const agent = await host.createSession(settings);
const key = { idempotencyKey: "Case\0A" };
const events: Array<RunEvent> = [];
const release = Promise.withResolvers<void>();
const entered = Promise.withResolvers<void>();
const seen: Array<string> = [];
faux.setResponses(
  Array.from({ length: 12 }, () => ({ messages }) => {
    const last = messages.at(-1);
    assert.ok(last?.role === "user" && typeof last.content === "string");
    seen.push(last.content);
    return reply("done");
  }),
);

for (const idempotencyKey of ["", "😀".repeat(256)]) {
  await assert.rejects(agent.submit("bad", { idempotencyKey }), /idempotency key/);
}

const submitting = agent.submit("original", {
  ...key,
  onEvent(event) {
    events.push(event);
    if (event.type === "user_message") {
      entered.resolve();
      return release.promise;
    }
  },
});
const duplicate = agent.submit("ignored", key);
const first = await submitting;
assert.deepEqual(await duplicate, first);
assert.ok(first.completion);
await entered.promise;
assert.deepEqual(seen, []);
assert.equal((await agent.getRun(first.runId))?.reason, "running");
assert.deepEqual(events.at(-1), {
  type: "user_message",
  runId: first.runId,
  sessionId: agent.sessionId,
  messageId: first.messageId,
  content: "original",
});
const receipt = { runId: first.runId, messageId: first.messageId };
assert.deepEqual(await agent.submit("retry", key), receipt);
const part = { type: "text" as const, text: "second" };
const second = agent.submit([part], { idempotencyKey: "case\0A" });
part.text = "changed";
const third = agent.submit("third");
const fourth = agent.submit("fourth", { idempotencyKey: "Case\0B" });
await assert.rejects(agent.run("busy"), /already active/);
release.resolve();
assert.equal((await first.completion).reason, "completed");
for (const next of [second, third, fourth]) {
  assert.equal((await (await next).completion)?.reason, "completed");
}
assert.deepEqual(seen, ["original", "second", "third", "fourth"]);

const started = Promise.withResolvers<void>();
const interrupted = agent.submit("cancel before commit", {
  idempotencyKey: "retry",
  onEvent(event) {
    if (event.type === "run_start") {
      started.resolve();
      return new Promise<never>(() => {});
    }
  },
});
await started.promise;
const waiting = agent.submit("queued", { idempotencyKey: "queued" });
const rejected = Promise.all(
  [interrupted, waiting].map((p) => assert.rejects(p, { name: "AbortError" })),
);
agent.abort();
const retry = agent.submit("retry after cancel", { idempotencyKey: "retry" });
await rejected;
assert.equal((await (await retry).completion)?.reason, "completed");
assert.equal(seen.at(-1), "retry after cancel");

const active = await agent.submit("cancel after commit", {
  idempotencyKey: "active",
  onEvent(event) {
    if (event.type === "user_message") {
      return new Promise<never>(() => {});
    }
  },
});
const invalid = assert.rejects(agent.submit("invalid", { timeoutMs: -1 }), RangeError);
const controller = new AbortController();
const cancelled = assert.rejects(agent.submit("removed", { signal: controller.signal }), {
  name: "AbortError",
});
controller.abort();
const next = agent.submit("after", { idempotencyKey: "😀".repeat(255) });
agent.abort(active.runId);
await Promise.all([invalid, cancelled]);
assert.equal((await active.completion)?.reason, "aborted");
const following = await next;
agent.abort(active.runId);
assert.equal((await following.completion)?.reason, "completed");
assert.equal(seen.at(-1), "after");
assert.deepEqual(await agent.submit("ignored", { idempotencyKey: "active" }), {
  runId: active.runId,
  messageId: active.messageId,
});

const closing = await agent.submit("closing", {
  onEvent(event) {
    if (event.type === "user_message") {
      return new Promise<never>(() => {});
    }
  },
});
const queued = Promise.all(
  Array.from({ length: 64 }, () => assert.rejects(agent.submit("discard"), { name: "AbortError" })),
);
await assert.rejects(agent.submit("overflow"), /Too many pending/);
assert.deepEqual(await agent.submit("retry when full", key), receipt);
await host.close();
await queued;
assert.equal((await closing.completion)?.reason, "aborted");
await assert.rejects(agent.submit("late"), /closed/i);

await using reopened = await openLocalHost({ dataDir }, models);
await using restored = await reopened.resumeSession(agent.sessionId, settings);
assert.deepEqual(await restored.submit("after restart", key), receipt);
assert.equal((await restored.getRun(receipt.runId))?.reason, "completed");
await using other = await reopened.createSession(settings);
assert.equal((await (await other.submit("independent", key)).completion)?.reason, "completed");
assert.deepEqual(seen, [
  "original",
  "second",
  "third",
  "fourth",
  "retry after cancel",
  "after",
  "independent",
]);

await steering(other);
using db = new DatabaseSync(join(dataDir, "history.db"));
db.exec(
  "CREATE TRIGGER reject_key BEFORE INSERT ON prompt_keys BEGIN SELECT raise(ABORT,'reject'); END",
);
await assert.rejects(
  restored.submit([{ type: "text", text: "rolled back", textSignature: "rollback signature" }], {
    idempotencyKey: "rollback",
  }),
  /history/,
);
db.exec("DROP TRIGGER reject_key");
assert.equal(db.prepare("SELECT 1 FROM blocks WHERE text = 'rolled back'").get() ?? null, null);
assert.equal(
  db
    .prepare("SELECT 1 FROM event_replay WHERE text_signatures LIKE '%rollback signature%'")
    .get() ?? null,
  null,
);
assert.equal(
  (await (await restored.submit("accepted", { idempotencyKey: "rollback" })).completion)?.reason,
  "completed",
);
console.log(process.versions.bun ? "bun" : "node");
