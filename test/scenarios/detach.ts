import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage as reply,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { openLocalHost } from "#agent/host.js";
import { limits, reattach, scriptedExec } from "./reattach.js";
import { openHost, SessionError } from "waykr";
import type { RunEvent } from "waykr";

const dataDir = process.argv[2];
assert.ok(dataDir);
const model = fauxProvider().getModel();
const options = { model };
const first = createAssistantMessageEventStream();
const started = Promise.withResolvers<void>();
let requests = 0;
const models = {
  getModel: () => model,
  streamSimple() {
    requests++;
    if (requests === 1) {
      started.resolve();
      return first;
    }
    const stream = createAssistantMessageEventStream();
    if (requests === 2) {
      stream.push({ type: "done", message: reply("second"), reason: "stop" });
    }
    return stream;
  },
};

await assert.rejects(openLocalHost({ detached: { maxSessions: -1 } }, models), RangeError);
await assert.rejects(openLocalHost({ detached: { idleTimeoutMs: 0 } }, models), RangeError);
await using host = await openLocalHost(
  { dataDir, detached: { maxSessions: 1, idleTimeoutMs: 50 } },
  models,
);
await using peer = await openLocalHost({ dataDir }, models);
await using original = await host.createSession(options);
const id = original.sessionId;
const controller = new AbortController();
const delivered = Promise.withResolvers<void>();
const seen: Array<string> = [];
const callbacks = {
  signal: controller.signal,
  onEvent(event: RunEvent) {
    seen.push(event.type);
    if (event.type === "user_message") {
      delivered.resolve();
      return new Promise<never>(() => {});
    }
  },
};
const receipt = await original.submit("one", { ...callbacks, idempotencyKey: "one" });
await delivered.promise;
const queued = original.submit("two", callbacks);
await original.detach();
controller.abort();
await started.promise;
await using other = await host.createSession(options);
await assert.rejects(other.detach(), { code: "detachLimit" });
assert.equal((await other.run("still attached", { timeoutMs: 0 })).reason, "timeout");
assert.equal(await other.waitForRun(receipt.runId), undefined);
assert.equal(await other.getRun(receipt.runId), undefined);
await assert.rejects(peer.attachSession(id), { code: "notFound" });
await assert.rejects(peer.resumeSession(id, options), { code: "busy" });

// An active run keeps its environment even beyond the idle timeout.
await delay(100);
const attaching = host.attachSession(id);
await assert.rejects(host.attachSession(id), { code: "notFound" });
await using next = await attaching;
assert.equal(next.cwd, original.cwd);
assert.equal(await next.currentRunId(), receipt.runId);
await original.close();
assert.throws(() => original.abort(), /closed/);
assert.throws(() => original.steer("late"), /closed/);
await assert.rejects(original.run("late"), /closed/);
await assert.rejects(original.submit("late"), /closed/);
await assert.rejects(original.detach(), /closed/);
const completed = next.waitForRun(receipt.runId);
first.push({ type: "done", message: reply("first"), reason: "stop" });
assert.equal((await completed)?.reason, "completed");
assert.equal((await receipt.completion)?.reason, "completed");
const second = await queued;
assert.equal((await second.completion)?.reason, "completed");
assert.deepEqual(seen, ["run_start", "user_message"]);
assert.equal(requests, 2);
assert.equal(await next.currentRunId(), undefined);
assert.equal((await next.waitForRun(second.runId))?.reason, "completed");
assert.deepEqual(await other.getRequests(receipt.runId), []);
assert.equal((await next.getRequests(receipt.runId)).length, 1);
assert.deepEqual(await next.submit("ignored", { idempotencyKey: "one" }), {
  messageId: receipt.messageId,
  runId: receipt.runId,
});
const events: Array<string> = [];
for await (const event of next.transcript()) {
  events.push(event.type);
}
assert.deepEqual(events, ["user_message", "agent_message", "user_message", "agent_message"]);

await next.detach();
await using attached = await host.attachSession(id);
await delay(100);
assert.equal(await attached.currentRunId(), undefined);
const timed = attached.run("timeout", { timeoutMs: 100 });
await attached.detach();
assert.equal((await timed).reason, "timeout");

// Once idle, expiry releases the writer lock and only durable history remains.
async function reopen() {
  for (let attempt = 0; ; attempt++) {
    try {
      return await peer.resumeSession(id, options);
    } catch (error) {
      if (!(error instanceof SessionError && error.code === "busy" && attempt < 100)) {
        throw error;
      }
      await delay(10);
    }
  }
}
await using reopened = await reopen();
await assert.rejects(host.attachSession(id), { code: "notFound" });
assert.equal((await reopened.waitForRun(receipt.runId))?.reason, "completed");

const pending = await other.submit("shutdown");
await other.detach();
await host.close();
assert.equal((await pending.completion)?.reason, "aborted");
await using restored = await peer.resumeSession(other.sessionId, options);
assert.equal((await restored.getRun(pending.runId))?.reason, "aborted");
let stalled: AbortSignal | undefined;
await using live = await openHost({
  dataDir,
  onDiagnostic(record, signal) {
    if (record.type === "execution_start") {
      stalled = signal;
      return new Promise<never>(() => {});
    }
  },
});
const local = {
  cwd: dataDir,
  limits,
  model: { provider: "openai", id: "gpt-5.2" },
  inference: {
    apiKey: "sk-placeholder",
    fetch: async (_: unknown, init?: RequestInit) => scriptedExec(String(init?.body)),
  },
};
await using owner = await live.createSession(local);
await reattach(
  owner,
  () => owner.detach(),
  live.attachSession,
  (id) => live.resumeSession(id, local),
);
await live.close();
assert.equal(stalled?.aborted, true);
assert.ok(live.droppedDiagnostics() > 1);
console.log(process.versions.bun ? "bun" : "node");
