import assert from "node:assert/strict";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { compare as compareTrials } from "../../eval/compare.js";
import { grade } from "../../eval/contract.js";
import type { Task } from "../../eval/contract.js";
import { open } from "../../eval/open.js";
import { prompt } from "../../eval/run.js";
import { summarize } from "../../eval/report.js";
import { answer, play, script } from "./evaluation-support.js";

// Run the actual stdio tools in CI without requiring a shell launcher.
const release = open.releaseNotes(3);
const task: Task = {
  ...release,
  suite: "controlled",
  tools: { ...release.tools, issues: { ...release.tools.issues, delayMs: 400 } },
};
assert.doesNotMatch(prompt(task, 0), /verified/);
const join = `
  const {issues} = (await (await (await mcp.tracker.listOpen({repo:"atlas"})).result()).json()).structuredContent
  const numbers = [...new Set([...(await file("commits.txt").text()).matchAll(/#([0-9]+)/g)].map(m=>Number(m[1])))]
  const matches = numbers.flatMap(n=>issues.filter(i=>i.number===n).map(({number,owner})=>({number,owner})))
`;
const filter = `
  const {verified} = (await (await (await mcp.ci.verifiedFixes({repo:"atlas"})).result()).json()).structuredContent
  const matches = await execution(1).result()
  return matches.filter(m=>!verified.includes(m.number)).map(m=>m.number)
`;
const group = `
  const result = {}
  for(const {number,owner} of matches) if(kept.includes(number)) (result[owner]??=[]).push(number)
  return result
`;
const result = await play(
  task,
  script(join + "return matches"),
  script(filter),
  answer,
  script("const matches=await execution(1).result(),kept=await execution(3).result()" + group),
  answer,
);
assert.ok(result.pass, JSON.stringify(result.evidence));
const stats = summarize(task, result);
assert.equal(stats.reactions.length, 1);
assert.ok(stats.reactions[0]);
assert.ok(stats.reactions[0].observationMs !== null);
assert.ok(stats.inputBytes > 0);
assert.ok(stats.byTurn[1]?.readBytes.result);
assert.equal(stats.reactions[0].overlap, true);
assert.ok(stats.deliveries.some((d) => d.id === 2 && d.caller === 1 && d.ms >= 0));
assert.equal(stats.repeatedCalls, 0);
const missing = result.evidence.events.filter((e) => e.name !== "update:0");
assert.ok(!grade(task, { ...result.evidence, events: missing }).pass);

// A correct answer can come from the transcript even if no value was reused.
const answers = result.evidence.replies;
const replay = (...calls: Array<string>) => {
  const events = ["turn:0", ...calls, "reply:0", "turn:1", "reply:1"].map((name, at) => ({
    name,
    at,
  }));
  const evidence = { replies: answers, events, states: {} };
  return summarize(task, { ...result, evidence, ...grade(task, evidence) });
};
const concurrent = replay(
  "call:issues",
  "update:0",
  "call:verified",
  "result:verified",
  "result:issues",
);
const serial = replay(
  "call:issues",
  "update:0",
  "result:issues",
  "call:verified",
  "result:verified",
);
assert.ok(concurrent.pass && serial.pass);
assert.equal(concurrent.reactions[0]?.overlap, true);
assert.equal(serial.reactions[0]?.overlap, false);
const early = replay(
  "call:verified",
  "result:verified",
  "call:issues",
  "update:0",
  "result:issues",
);
assert.ok(early.exact && !early.pass);
assert.deepEqual(early.effects, []);
assert.deepEqual(early.ordering, ["expected verified after user input 0"]);
const repeated = replay(
  "call:issues",
  "update:0",
  "result:issues",
  "call:issues",
  "result:issues",
  "call:verified",
  "result:verified",
);
assert.ok(repeated.pass);
assert.deepEqual(
  repeated.byTurn.map((t) => t.repeats),
  [1, 0],
);

const identity = {
  provider: "local",
  model: "faux",
  effort: "low",
  timeoutMs: 4000,
  maxRequests: 10,
  suite: release.suite,
  task: "releaseNotes",
  spec: "notes",
  seed: 3,
  iteration: 0,
};
const comparison = compareTrials([{ ...identity, ...early }], [{ ...identity, ...concurrent }]);
assert.deepEqual(comparison.pairs[0]?.before.ordering, early.ordering);
assert.equal(comparison.pairs[0]?.after.reactions[0]?.overlap, true);
assert.equal(comparison.pairs[0]?.after.reactions[0]?.ms, 1);
assert.equal(comparison.pairs[0]?.after.reactions[0]?.replyMs, 4);

const expired = open.releaseExpired(3);
const snapshot = await play(
  {
    ...expired,
    suite: "controlled",
    tools: { ...expired.tools, issues: { ...expired.tools.issues, delayMs: 300 } },
  },
  script(join + "return matches"),
  script(filter),
  answer,
  script(`text(await execution(1).result().catch(e=>e.name))
    const {issues:matches}= (await (await execution(2).result()).json()).structuredContent
    const {verified}= (await (await execution(4).result()).json()).structuredContent
    const numbers=[...new Set([...(await file("commits.txt").text()).matchAll(/#([0-9]+)/g)].map(m=>Number(m[1])))]
    const result={}
    for(const n of numbers) {
      const row=matches.find(m=>m.number===n)
      if(row && !verified.includes(n)) (result[row.owner]??=[]).push(n)
    }
    return result`),
  answer,
);
assert.ok(snapshot.pass, JSON.stringify(snapshot.evidence));
const followUp = summarize(expired, snapshot).byTurn[1];
assert.deepEqual(followUp?.preview, { visible: 0, total: 4 });
assert.ok(followUp && (followUp.readBytes.reply ?? 0) > 32 * 1024);
assert.equal(followUp.readBytes.result, undefined);
assert.ok(
  snapshot.trace.some(
    (t) => t.role === "output" && JSON.stringify(t.value).includes("ExecutionExpired"),
  ),
);
assert.ok(
  !grade(expired, {
    ...snapshot.evidence,
    events: snapshot.evidence.events.filter((e) => e.name !== "expired"),
  }).pass,
);

const artifacts = open.releaseArtifacts(3);
assert.ok(artifacts.tools.batch);
const batch: Task = {
  ...artifacts,
  suite: "controlled",
  tools: {
    ...artifacts.tools,
    issues: { ...artifacts.tools.issues, delayMs: 0 },
    batch: { ...artifacts.tools.batch, delayMs: 700 },
  },
};
const published = await play(
  batch,
  script(
    join +
      `
    await publish(matches,"matches")
    const batch = await mcp.artifacts.process({numbers:matches.map(m=>m.number).join(",")})
    return (await (await batch.result()).json()).structuredContent.ticket
  `,
  ),
  script(`
    const matches = await (await execution(1).publication("matches")).value()
    const {verified} = (await (await (await mcp.ci.verifiedFixes({repo:"atlas"})).result()).json()).structuredContent
    return matches.filter(m=>!verified.includes(m.number)).map(m=>m.number)
  `),
  answer,
  script(
    `const matches = await (await execution(1).publication("matches")).value()
    const kept = await execution(4).result()` + group,
  ),
  answer,
  script("return execution(1).result()"),
  answer,
);
assert.ok(published.pass, JSON.stringify(published.evidence));
const output = published.trace.filter((e) => e.role === "output").flatMap((e) => e.value);
assert.doesNotMatch(JSON.stringify(output), /release details/);
const results = output.flatMap((block) => {
  assert.equal(typeof block, "string");
  const item: unknown = JSON.parse(String(block));
  assert.ok(item && typeof item === "object");
  return "result" in item ? [item.result] : [];
});
assert.deepEqual(
  results,
  batch.turns.map((turn) => ({ value: turn.answer })),
);
const diagnostics = summarize(batch, published);
assert.equal(diagnostics.repeatedCalls, 0);
assert.ok(diagnostics.byTurn[1]?.readBytes.publication);
assert.ok(diagnostics.byTurn[0]?.unfinished);
const exposed = grade(batch, { ...published.evidence, states: { "preview:1": "3" } });
assert.ok(exposed.exact && !exposed.pass);
assert.deepEqual(exposed.effects, ["exposed follow-up data before turn 1"]);

const regression = open.buildRegression(3);
const compare: Task = { ...regression, suite: "controlled" };
const runs = await play(
  compare,
  script(
    'return Promise.all(["v1.3","v1.4"].map(async tag=>(await (await mcp.ci.jobTimes({tag})).result()).json()))',
  ),
  reply('{"job":"compile","increaseSeconds":25}'),
);
assert.ok(runs.pass, JSON.stringify(runs.evidence));
assert.equal(summarize(compare, runs).peakMcp, 2);

const failed = open.incidentOwner(3);
const fallback = await play(
  { ...failed, suite: "controlled" },
  script(
    'const alert=await (await mcp.alerts.incident({id:"INC-124"})).result(); const rotation=await (await mcp.oncall.current({team:"edge"})).result();return rotation.isError',
  ),
  reply('{"team":"edge","engineer":"engineer-26","source":"fallback"}'),
);
assert.ok(fallback.pass);
assert.ok(
  fallback.trace.some((e) => e.role === "output" && JSON.stringify(e.value).includes("true")),
);

if (process.env.WAYKR_EVAL_SANDBOX) {
  const job = open.testFailures(3);
  const trial = await play(
    job,
    script(
      'await (await bash("echo hello > /scratch/message")).result(); return (await bash("cat /scratch/message")).output.text()',
    ),
    script(
      'const id=(await (await (await mcp.ci.latestRun({branch:"main"})).result()).json()).structuredContent.id;return (await (await mcp.ci.testReport({runId:id})).result()).json()',
    ),
    reply('{"runId":"run-718","failures":["cart.add","search.empty"]}'),
  );
  assert.ok(trial.pass);
  assert.ok(
    trial.trace.some((t) => t.role === "output" && JSON.stringify(t.value).includes("hello")),
  );
}
console.log(process.versions.bun ? "bun" : "node");
