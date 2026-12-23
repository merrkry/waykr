import assert from "node:assert/strict";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { grade } from "../../eval/contract.js";
import type { Task } from "../../eval/contract.js";
import { open } from "../../eval/open.js";
import { prompt } from "../../eval/run.js";
import { summarize } from "../../eval/report.js";
import { play, script } from "./evaluation-support.js";

// Run the actual stdio tools in CI without requiring a shell launcher.
const release = open.releaseNotes(3);
const task: Task = {
  ...release,
  suite: "controlled",
  tools: { ...release.tools, issues: { ...release.tools.issues, delayMs: 400 } },
};
assert.doesNotMatch(prompt(task, 0), /verified/);
const result = await play(
  task,
  script('return (await (await mcp.tracker.listOpen({repo:"atlas"})).result()).json()'),
  script(
    'await (await mcp.ci.verifiedFixes({repo:"atlas"})).result();return execution(1).result()',
  ),
  reply("[1015,1022,1007,1011]"),
  script("return execution(1).result()"),
  reply('{"platform":[1015],"client":[1022,1007],"storage":[1011]}'),
);
assert.ok(result.pass, JSON.stringify(result.evidence));
const stats = summarize(task, result);
assert.equal(stats.reactions.length, 1);
assert.ok(stats.reactions[0]);
assert.equal(stats.repeatedCalls, 0);
const missing = result.evidence.events.filter((e) => e.name !== "update:0");
assert.ok(!grade(task, { ...result.evidence, events: missing }).pass);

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
  script(`
    const {issues} = (await (await (await mcp.tracker.listOpen({repo:"atlas"})).result()).json()).structuredContent
    const numbers = [...new Set([...(await file("commits.txt").text()).matchAll(/#([0-9]+)/g)].map(m=>Number(m[1])))]
    const matches = numbers.flatMap(n=>issues.filter(i=>i.number===n).map(({number,owner})=>({number,owner})))
    await publish(matches,"matches")
    const batch = await mcp.artifacts.process({numbers:matches.map(m=>m.number).join(",")})
    return (await (await batch.result()).json()).structuredContent.ticket
  `),
  script(`
    const matches = await (await execution(1).publication("matches")).value()
    const {verified} = (await (await (await mcp.ci.verifiedFixes({repo:"atlas"})).result()).json()).structuredContent
    return matches.filter(m=>!verified.includes(m.number)).map(m=>m.number)
  `),
  reply("[1015,1022,1007,1011]"),
  script(`
    const matches = await (await execution(1).publication("matches")).value()
    const result = {}, kept = await execution(4).result()
    for (const {number,owner} of matches) if (kept.includes(number)) (result[owner]??=[]).push(number)
    return result
  `),
  reply('{"platform":[1015],"client":[1022,1007],"storage":[1011]}'),
  script("return execution(1).result()"),
  reply('"batch-42"'),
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
assert.equal(summarize(batch, published).repeatedCalls, 0);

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
