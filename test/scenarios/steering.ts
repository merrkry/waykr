import assert from "node:assert/strict";
import type { Agent } from "waykr";

// Hold the first request while admitting follow-up and steering messages.
// The active run must finish generating before it sees either correction.
export async function steering(agent: Pick<Agent, "submit" | "currentRunId">) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: Array<string> = [];
  const first = await agent.submit("initial", {
    onEvent(event) {
      if (event.type === "user_message" && typeof event.content === "string") {
        events.push(event.content);
      }
      if (event.type === "request_start") {
        events.push("generate");
        started.resolve();
        return release.promise;
      }
      if (event.type === "agent_message") {
        events.push("reply");
      }
    },
  });
  await started.promise;
  const queued = agent.submit("next run");
  const a = agent.submit("one", { steer: true });
  const b = agent.submit("two", { steer: true });
  assert.equal(await agent.currentRunId(), first.runId);
  release.resolve();
  const receipts = await Promise.all([a, b]);
  assert.notEqual(receipts[0].messageId, receipts[1].messageId);
  for (const receipt of receipts) {
    assert.equal(receipt.runId, first.runId);
    assert.equal(receipt.completion, undefined);
  }
  assert.equal((await first.completion)?.reason, "completed");
  assert.deepEqual(events, ["initial", "generate", "reply", "one", "two", "generate", "reply"]);
  const next = await queued;
  assert.notEqual(next.runId, first.runId);
  assert.equal((await next.completion)?.reason, "completed");
}
