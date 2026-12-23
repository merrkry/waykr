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
  script('return (await mcp.tracker.listOpen({repo:"atlas"})).json()'),
  script('await mcp.ci.verifiedFixes({repo:"atlas"});return execution(1).result()'),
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
const regression = open.buildRegression(3);
const compare: Task = { ...regression, suite: "controlled" };
const runs = await play(
  compare,
  script(
    'return Promise.all(["v1.3","v1.4"].map(async tag=>(await mcp.ci.jobTimes({tag})).json()))',
  ),
  reply('{"job":"compile","increaseSeconds":25}'),
);
assert.ok(runs.pass, JSON.stringify(runs.evidence));
assert.equal(summarize(compare, runs).peakMcp, 2);

const failed = open.incidentOwner(3);
const fallback = await play(
  { ...failed, suite: "controlled" },
  script(
    'const alert=await mcp.alerts.incident({id:"INC-124"}); const rotation=await mcp.oncall.current({team:"edge"});return rotation.isError',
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
      'const id=(await (await mcp.ci.latestRun({branch:"main"})).json()).structuredContent.id;return (await mcp.ci.testReport({runId:id})).json()',
    ),
    reply('{"runId":"run-718","failures":["cart.add","search.empty"]}'),
  );
  assert.ok(trial.pass);
  assert.ok(
    trial.trace.some((t) => t.role === "output" && JSON.stringify(t.value).includes("hello")),
  );
}
console.log(process.versions.bun ? "bun" : "node");
