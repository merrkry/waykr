import assert from "node:assert/strict";
import { openHost } from "waykr";
import type { DiagnosticRecord, RunEvent } from "waykr";

const records: Array<DiagnosticRecord> = [];
await using host = await openHost({
  onDiagnostic(record) {
    records.push(record);
  },
});
const model = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
const calls: Array<{ messages: Array<{ role: string; content: string }>; tools?: Array<unknown> }> =
  [];
const parse: (text: string) => (typeof calls)[number] = JSON.parse;
function usage(prompt_tokens: number, cached_tokens?: number) {
  return { prompt_tokens, prompt_tokens_details: { cached_tokens }, completion_tokens: 10 };
}
const replies: Array<ReturnType<typeof usage> | Response> = [
  // No reported activity, a warm read, then an omitted counter and a cold miss.
  usage(9000, 0),
  usage(9100, 8000),
  usage(9200),
  usage(9300, 0),
  // A partial loss, followed by a total miss.
  usage(9400, 9000),
  usage(9500, 2000),
  usage(9600, 0),
  // Trigger compaction. Only the conversation has established a warm prefix.
  usage(990_000, 9000),
  usage(40_000, 0),
  usage(8000, 0),
  // Establish the new prefix and lose it on a later append.
  usage(9000, 7500),
  usage(9500, 0),
];
const inference = {
  apiKey: "sk-private",
  async fetch(_: unknown, init?: RequestInit) {
    calls.push(parse(String(init?.body)));
    const next = replies.shift();
    assert.ok(next);
    if (next instanceof Response) {
      return next;
    }
    const event = {
      usage: next,
      choices: [
        { index: 0, delta: { role: "assistant", content: "private reply" }, finish_reason: "stop" },
      ],
    };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  },
};
await using session = await host.createSession({ model, inference });
const progress: Array<RunEvent> = [];
async function run(prompt = "private prompt") {
  const result = await session.run(prompt, {
    onEvent(event) {
      progress.push(event);
    },
  });
  assert.equal(result.reason, "completed", JSON.stringify(result));
  assert.equal(result.text, "private reply");
  return result;
}
for (let i = 0; i < 5; i++) {
  await run();
}
const partial = await run();
const miss = await run();
await run("old context " + "x".repeat(80_000));
const compacted = await run("keep this");
assert.equal(compacted.compactions, 1);
const [before, summary, after] = calls.slice(-3);
assert.ok(before && summary && after);
assert.equal(summary.tools, undefined);
assert.match(JSON.stringify(summary.messages), /old context/);
assert.deepEqual(after.tools, before.tools);
assert.deepEqual(after.messages[0], before.messages[0]);
assert.doesNotMatch(JSON.stringify(after.messages), /old context/);
assert.equal(after.messages.at(-1)?.content, "keep this");
await run();
const later = await run();
assert.equal(replies.length, 0);
assert.deepEqual(calls.at(-1)!.messages.slice(0, after.messages.length), after.messages);
// An overflow retry is not a cache baseline for the next turn.
replies.push(
  usage(9600, 8000),
  Response.json({ error: { message: "prompt is too long" } }, { status: 400 }),
  usage(9000, 0),
  usage(8800, 8000),
  usage(9000, 0),
);
await run();
assert.equal((await run()).retries, 1);
await run();
assert.equal(replies.length, 0);
replies.push(usage(9100, 8000), usage(9200, 0));
await run();
const cancelled = await session.run("cancel", {
  onEvent(event) {
    if (event.type === "request_start") {
      session.abort();
    }
  },
});
assert.equal(cancelled.reason, "aborted");
await run();
assert.equal(replies.length, 0);
const transcript = [];
for await (const event of session.transcript()) {
  transcript.push(event);
}
assert.doesNotMatch(JSON.stringify([calls, progress, transcript]), /cache_miss/);
await session.close();
await host.close();
assert.equal(records.length, 4);
for (const [index, run, phase, requestIndex, hits] of [
  [0, partial, "append", 1, 2000],
  [1, miss, "append", 1, 0],
  [2, compacted, "post_compaction", 2, 0],
  [3, later, "append", 1, 0],
] as const) {
  const record = records[index];
  assert.ok(record?.type === "cache_miss");
  assert.equal(record.level, "warning");
  assert.equal(record.sessionId, run.sessionId);
  assert.equal(record.runId, run.runId);
  assert.equal(record.requestIndex, requestIndex);
  assert.equal(record.phase, phase);
  assert.equal(record.cacheRead, hits);
  assert.ok(record.expectedRead > 1024 && record.expectedRead <= record.promptTokens);
}
assert.doesNotMatch(JSON.stringify(records), /private|old context|exec|deepseek/);
console.log(process.versions.bun ? "bun" : "node");
