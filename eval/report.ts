import type { Task } from "./contract.js";
import type { evaluate } from "./run.js";

type Trial = Awaited<ReturnType<typeof evaluate>>;

// Diagnostics describe how the harness got there. They do not affect grade().
export function summarize(task: Task, trial: Trial) {
  const { requests, runs, jobs, evidence, pass, exact, elapsedMs } = trial;
  const sent = requests.filter((r) => r.usage || r.httpResponses);
  const decisions = sent.filter((r) => r.purpose === "conversation");
  const events = evidence.events;
  const reactions = task.turns.flatMap(({ update }, i) => {
    if (!update) {
      return [];
    }
    const start = events.findIndex((e) => e.name === "update:" + i);
    const change = events[start];
    const action = events.slice(start + 1).find((e) => e.name === "call:" + update.target);
    if (!change || !action) {
      return [null];
    }
    return [
      {
        ms: action.at - change.at,
        decisions: decisions.filter((r) => r.startedAt >= change.at && r.endedAt <= action.at)
          .length,
      },
    ];
  });
  const calls = events.filter((e) => e.name.startsWith("call:"));
  let active = 0,
    peak = 0;
  for (const event of events) {
    if (event.name.startsWith("call:")) {
      peak = Math.max(peak, ++active);
    }
    if (event.name.startsWith("result:")) {
      active--;
    }
  }
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
  for (const { usage: u } of runs) {
    tokens.input += u.input;
    tokens.cacheRead += u.cacheRead;
    tokens.cacheWrite += u.cacheWrite;
    tokens.output += u.output;
    tokens.reasoning += u.reasoning ?? 0;
    tokens.total += u.input + u.cacheRead + u.cacheWrite + u.output;
  }
  return {
    pass,
    exact,
    violations: trial.violations,
    reasons: evidence.replies.map((r) => r.reason),
    elapsedMs,
    requestMs: requests.reduce((n, r) => n + r.endedAt - r.startedAt, 0),
    tokens,
    requests: sent.length,
    unknownUsage: sent.filter((r) => !r.usage).length,
    decisions: decisions.length,
    toolCalls: runs.reduce((n, r) => n + r.calls, 0),
    failedScripts: jobs.filter((j) => j.kind === "quickjs" && j.status === "failed").length,
    unfinished: jobs.filter(
      (j) => j.status === "running" && !(j.id === 1 && task.initial && "log" in task.initial),
    ).length,
    mcpCalls: calls.length,
    repeatedCalls: calls.length - new Set(calls.map((c) => c.name)).size,
    invalidCalls: events.filter((e) => e.name.startsWith("invalid:")).length,
    peakMcp: peak,
    reactions,
  };
}
