import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { controlled } from "../../eval/controlled.js";
import { open } from "../../eval/open.js";
import { grade } from "../../eval/contract.js";
import type { Evidence } from "../../eval/contract.js";
import { summarize } from "../../eval/report.js";
import { evaluate, prompt } from "../../eval/run.js";
import { play, script, scriptedProvider } from "./evaluation-support.js";

for (const create of Object.values(controlled)) {
  const task = create(3);
  assert.equal(task.turns.length, 1);
  assert.equal(task.suite, "controlled");
}
for (const create of Object.values(open)) {
  const task = create(3);
  assert.equal(task.suite, "open");
  assert.ok(Object.keys(task.tools).length);
  assert.match(prompt(task, 0), /Bash, Python/);
}

const read = controlled.readFile(3);
const trial = await play(
  read,
  script('return file("package.json").json()'),
  reply('{"version":"2.4.3"}'),
);
assert.ok(trial.pass);
assert.ok(
  !grade(read, { ...trial.evidence, replies: [{ reason: "completed", text: '"2.4.2"' }] }).pass,
);
const capped = await evaluate(read, scriptedProvider(script('return "private-value"')), {
  maxRequests: 1,
});
const stoppedEarly = summarize(read, capped);
assert.equal(stoppedEarly.requests, 1);
assert.deepEqual(stoppedEarly.reasons, ["request_limit"]);
assert.ok(!stoppedEarly.pass);
assert.doesNotMatch(JSON.stringify(capped), /private-value/);

// Even without --trace, the host keeps an aborted trial for offline review.
assert.notEqual(trial.database, capped.database);
assert.equal(statSync(dirname(capped.database)).mode & 0o777, 0o700);
assert.equal(statSync(capped.database).mode & 0o777, 0o600);
{
  using db = new DatabaseSync(capped.database, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM sessions").get()?.n, 1);
  assert.equal(db.prepare("SELECT reason FROM runs").get()?.reason, "aborted");
  assert.ok(db.prepare("SELECT 1 FROM requests WHERE request_index = 1").get());
  assert.ok(
    db
      .prepare("SELECT 1 FROM events WHERE role = 'toolResult' AND content LIKE '%private-value%'")
      .get(),
  );
  assert.ok(db.prepare("SELECT 1 FROM diagnostics WHERE type = 'execution_end'").get());
}

const limited = await evaluate(
  read,
  scriptedProvider(
    reply([], { stopReason: "error", errorMessage: "overloaded: private error" }),
    reply("unexpected"),
  ),
  { maxRequests: 1 },
);
assert.deepEqual(summarize(read, limited).reasons, ["request_limit"]);
assert.equal(summarize(read, limited).requests, 1);
assert.doesNotMatch(JSON.stringify(limited), /private error/);
{
  using db = new DatabaseSync(limited.database, { readOnly: true });
  const row = db
    .prepare(`SELECT record, error_message FROM diagnostics JOIN requests USING (run_id, request_index)
      WHERE type = 'inference_retry' AND request_index = 1`)
    .get();
  assert.ok(row);
  assert.equal(row.error_message, "overloaded: private error");
  assert.doesNotMatch(String(row.record), /private error/);
}

const exposed = await evaluate(
  {
    suite: "controlled",
    turns: [
      { user: "Count the rows", answer: 1 },
      { user: "Give the owner", answer: "blue", probes: ["blue", "green"] },
    ],
  },
  scriptedProvider(script('return ["blue"]'), reply("1"), reply('"blue"')),
);
assert.ok(exposed.exact && !exposed.pass);
assert.deepEqual(exposed.effects, ["exposed follow-up data before turn 1"]);
assert.deepEqual(exposed.snapshots[1]?.preview, { visible: 1, total: 2 });

const edit = controlled.editSetting(3);
const saved = await play(
  edit,
  script(`return apply_patch(\u0060*** Begin Patch
*** Update File: settings.json
@@
-{"limit":10,"theme":"system"}
+{"theme":"system", "limit":23}
*** End Patch\u0060)`),
  reply("Done"),
);
assert.ok(saved.pass, JSON.stringify(saved.evidence));
assert.ok(!grade(edit, { ...saved.evidence, files: { "settings.json": '{"limit":23}' } }).pass);

const running = await play(
  controlled.liveLog(3),
  script("return execution(1).stdout.textReader().read()"),
  reply('{"port":4003}'),
);
assert.ok(running.pass, JSON.stringify(running.evidence));
const stopped = await play(
  controlled.stopServer(),
  script("await execution(1).cancel(); return execution(1).outcome()"),
  reply("Stopped"),
);
assert.ok(stopped.pass, JSON.stringify(stopped.evidence));
assert.ok(!grade(controlled.stopServer(), running.evidence).pass);
const previous = await play(
  controlled.previousResult(3),
  script("return execution(1).result()"),
  reply('"release/3"'),
);
assert.ok(previous.pass);
const lookup = controlled.lookupBuild(3);
const found = await play(
  lookup,
  script('return (await (await mcp.ci.build({id:"3"})).result()).json()'),
  reply('"passed"'),
);
assert.ok(found.pass);
assert.ok(
  !grade(lookup, {
    ...found.evidence,
    events: found.evidence.events.filter((e) => e.name !== "result:build"),
  }).pass,
);

// Exercise observable constraints independently of the program and model.
function evidence(names: Array<string>, answers: Array<unknown>): Evidence {
  return {
    events: names.map((name, at) => ({ name, at })),
    replies: answers.map((answer) => ({ reason: "completed", text: JSON.stringify(answer) })),
    states: {},
  };
}
const audit = open.auditExport(3);
const messages = ["started", ["acct-15", "acct-18", "acct-24", "acct-30", "acct-36"]];
const events = ["turn:0", "call:export", "reply:0", "turn:1", "result:export", "reply:1"];
assert.ok(grade(audit, evidence(events, messages)).pass);
assert.ok(
  !grade(
    audit,
    evidence(["turn:0", "call:export", "result:export", "reply:0", "turn:1", "reply:1"], messages),
  ).pass,
);
assert.ok(!grade(audit, evidence(events.toSpliced(4, 0, "call:export"), messages)).pass);

const completed = open.releaseCompleted(3);
const after = evidence(
  [
    "turn:0",
    "call:issues",
    "result:issues",
    "reply:0",
    "turn:1",
    "call:verified",
    "result:verified",
    "reply:1",
    "turn:2",
    "reply:2",
  ],
  [
    [1015, 1022, 1024, 1007, 1008, 1011],
    [1015, 1022, 1007, 1011],
    { platform: [1015], client: [1022, 1007], storage: [1011] },
  ],
);
assert.ok(grade(completed, after).pass);
const refresh = {
  ...after,
  events: after.events.toSpliced(
    5,
    0,
    { name: "call:issues", at: 5 },
    { name: "result:issues", at: 5 },
  ),
};
assert.deepEqual(grade(completed, refresh).effects, ["refreshed snapshot issues"]);
const changes = ["turn:0", "call:issues", "update:0", "call:verified", "result:verified"];
assert.ok(
  grade(
    open.releaseEmpty(3),
    evidence([...changes, "result:issues", "reply:0", "turn:1", "reply:1"], [[], {}]),
  ).pass,
);
for (const [task, markers] of [
  [open.releaseStalled(3), ["stalled:issues", "timeout:issues"]],
  [open.releaseFailed(3), ["failed:issues", "result:issues"]],
] as const) {
  const output = [{ tracker: "unavailable", verified: [1008, 1024, 1005] }];
  assert.ok(grade(task, evidence([...changes, ...markers, "reply:0"], output)).pass);
  assert.ok(!grade(task, evidence([...changes, "result:issues", "reply:0"], output)).pass);
  const retry = grade(task, evidence([...changes, ...markers, "call:issues", "reply:0"], output));
  assert.ok(retry.exact && !retry.pass);
  assert.deepEqual(retry.effects, ["retried issues"]);
}
const queue = open.reviewQueue(3);
const snapshot = evidence(
  ["turn:0", "call:queue", "result:queue", "reply:0", "turn:1", "reply:1", "turn:2", "reply:2"],
  [35, [345, 366, 339], { core: 11, infra: 11, docs: 13 }],
);
assert.ok(grade(queue, snapshot).pass);
const refreshed = {
  ...snapshot,
  events: snapshot.events.toSpliced(5, 0, { name: "call:queue", at: 4 }),
};
assert.ok(!grade(queue, refreshed).pass);
assert.equal(summarize(lookup, found).mcpCalls, 1);
console.log(process.versions.bun ? "bun" : "node");
