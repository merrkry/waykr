import { completion } from "./contract.js";
import type { Task } from "./contract.js";
import type { evaluate } from "./run.js";

type Trial = Awaited<ReturnType<typeof evaluate>>;

// The model can act once every observation active at steering time has ended.
function observationDelay(timings: Trial["timings"], at: number) {
  const active = new Set<string>();
  let last: number | null = null;
  for (const event of timings) {
    if (event.type === "tool_start" && event.at <= at) {
      active.add(event.id);
    }
    if (event.type === "tool_end" && active.delete(event.id) && event.at >= at) {
      last = event.at - at;
    }
  }
  return last;
}

function reactions(task: Task, trial: Trial, decisions: Trial["requests"]) {
  const { evidence } = trial;
  const events = evidence.events;
  const names = events.map((e) => e.name);
  return task.turns.flatMap(({ update, target }, i) => {
    const goal = update?.target ?? target;
    if (!goal) {
      return [];
    }
    const start = names.indexOf((update ? "update:" : "turn:") + i);
    const change = events[start];
    const end = names.indexOf("reply:" + i);
    const call = names.indexOf("call:" + goal);
    const action = events[call];
    if (!change || end < start) {
      return [null];
    }
    const reply = events[end];
    if (!reply) {
      return [null];
    }
    const finish = update ? names.indexOf(completion(task, update.during)) : -1;
    const responded = action && call > start && call < end;
    return [
      {
        observationMs: update ? observationDelay(trial.timings, change.at) : null,
        replyMs: reply.at - change.at,
        ms: responded ? action.at - change.at : null,
        overlap: responded && finish > start ? call < finish : null,
        decisions: responded
          ? decisions.filter((r) => r.startedAt >= change.at && r.endedAt <= action.at).length
          : null,
      },
    ];
  });
}

function toolUsage(trial: Trial) {
  const calls = new Set<string>();
  const repeats = trial.snapshots.map(() => 0);
  let turn = 0;
  let mcpCalls = 0,
    active = 0,
    peak = 0;
  for (const { name } of trial.evidence.events) {
    if (name.startsWith("reply:")) {
      turn++;
    }
    if (name.startsWith("result:") || name.startsWith("timeout:")) {
      active--;
    }
    if (!name.startsWith("call:")) {
      continue;
    }
    peak = Math.max(peak, ++active);
    mcpCalls++;
    if (calls.has(name)) {
      repeats[turn] = (repeats[turn] ?? 0) + 1;
    }
    calls.add(name);
  }
  return { mcpCalls, repeatedCalls: mcpCalls - calls.size, peakMcp: peak, repeats };
}

function dependencies(trial: Trial) {
  const waits = new Set<string>();
  const completed = new Map<number, { at: number; kind: string }>();
  const deliveries = [];
  const reuse = trial.snapshots.map(() => new Map<string, number>());
  for (const e of trial.activity) {
    if (e.type === "settled") {
      completed.set(e.id, e);
      continue;
    }
    const pair = e.caller + "/" + e.id;
    if (e.type === "waiting") {
      waits.add(pair);
      continue;
    }
    const job = completed.get(e.id);
    if (waits.delete(pair) && job) {
      deliveries.push({ id: e.id, caller: e.caller, ms: e.at - job.at });
    }
    // A previous program can still be consuming its own MCP call in this turn.
    // Only credit reads by a new program. MCP result handles carry no reply data.
    const previous = trial.snapshots[e.turn - 1]?.ids;
    if (
      previous?.includes(e.id) &&
      !previous.includes(e.caller) &&
      (e.source !== "result" || job?.kind === "quickjs")
    ) {
      const sources = reuse[e.turn];
      sources?.set(e.source, (sources.get(e.source) ?? 0) + e.bytes);
    }
  }
  return { deliveries, reuse };
}

// Diagnostics describe how the harness got there. They do not affect grade().
export function summarize(task: Task, trial: Trial) {
  const { requests, runs, jobs, evidence, pass, exact, elapsedMs } = trial;
  const sent = requests.filter((r) => r.usage || r.httpResponses);
  const decisions = sent.filter((r) => r.purpose === "conversation");
  const { repeats, ...usage } = toolUsage(trial);
  const { deliveries, reuse } = dependencies(trial);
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
    ordering: trial.ordering,
    effects: trial.effects,
    answers: trial.turns,
    inputBytes: trial.inputBytes,
    deliveries,
    byTurn: trial.snapshots.map(({ running, preview }, i) => ({
      unfinished: running.length,
      repeats: repeats[i] ?? 0,
      readBytes: Object.fromEntries(reuse[i] ?? []),
      ...(preview && { preview }),
    })),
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
    ...usage,
    invalidCalls: evidence.events.filter((e) => e.name.startsWith("invalid:")).length,
    reactions: reactions(task, trial, decisions),
  };
}
