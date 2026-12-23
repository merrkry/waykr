import { completion } from "./contract.js";
import type { Task } from "./contract.js";
import type { evaluate } from "./run.js";

type Trial = Awaited<ReturnType<typeof evaluate>>;

// The model can act once every observation active at steering time has ended.
function observationDelay(timings: Trial["timings"], turn: number) {
  const active = new Set<string>();
  let start;
  for (const event of timings) {
    if (event.type === "update" && event.turn === turn) {
      if (!active.size) {
        return null;
      }
      start = event.at;
    }
    if (event.type === "tool_start" && start === undefined) {
      active.add(event.id);
    }
    if (
      event.type === "tool_end" &&
      active.delete(event.id) &&
      !active.size &&
      start !== undefined
    ) {
      return event.at - start;
    }
  }
  return null;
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
        observationMs: update ? observationDelay(trial.timings, i) : null,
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
    if (name.startsWith("turn:")) {
      turn = Number(name.slice(5));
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
  const completed = new Map<number, { at: number; kind: string; status: string }>();
  const deliveries = [];
  const reads = trial.snapshots.map(() => new Map<string, number>());
  for (const e of trial.activity) {
    if (e.type === "settled") {
      completed.set(e.id, e);
      continue;
    }
    if (e.type === "waiting") {
      continue;
    }
    const job = completed.get(e.id);
    if (e.waited && job) {
      deliveries.push({ id: e.id, caller: e.caller, ms: e.at - job.at });
    }
    // A previous program can still be consuming its own MCP call in this turn.
    // Only credit reads by a new program. MCP result handles carry no reply data.
    const previous = trial.snapshots[e.turn - 1]?.ids;
    if (
      previous?.includes(e.id) &&
      !previous.includes(e.caller) &&
      e.bytes > 0 &&
      (e.source !== "result" || (job?.kind === "quickjs" && job.status === "succeeded"))
    ) {
      const sources = reads[e.turn];
      sources?.set(e.source, (sources.get(e.source) ?? 0) + e.bytes);
    }
  }
  return { deliveries, reads };
}

// Diagnostics describe how the harness got there. They do not affect grade().
export function summarize(task: Task, trial: Trial) {
  const { requests, runs, jobs, evidence, pass, exact, elapsedMs } = trial;
  const decisions = requests.filter((r) => r.purpose === "conversation");
  const { repeats, ...usage } = toolUsage(trial);
  const { deliveries, reads } = dependencies(trial);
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
    inputBytes: requests.reduce((n, r) => n + r.inputBytes, 0),
    deliveries,
    byTurn: trial.snapshots.map(({ running, preview }, i) => ({
      unfinished: running.length,
      repeats: repeats[i] ?? 0,
      readBytes: Object.fromEntries(reads[i] ?? []),
      ...(preview && { preview }),
    })),
    reasons: evidence.replies.map((r) => r.reason),
    elapsedMs,
    requestMs: requests.reduce((n, r) => n + r.endedAt - r.startedAt, 0),
    tokens,
    requests: requests.length,
    unknownUsage: requests.filter((r) => !r.usage).length,
    decisions: decisions.length,
    toolCalls: runs.reduce((n, r) => n + r.calls, 0),
    failedScripts: trial.activity.filter(
      (e) => e.type === "settled" && e.kind === "quickjs" && e.status === "failed",
    ).length,
    unfinished: jobs.filter(
      (j) => j.status === "running" && !(j.id === 1 && task.initial && "log" in task.initial),
    ).length,
    ...usage,
    invalidCalls: evidence.events.filter((e) => e.name.startsWith("invalid:")).length,
    reactions: reactions(task, trial, decisions),
  };
}
