import { isDeepStrictEqual } from "node:util";
import type { Schema } from "effect";

// Each entry describes one available response. Several entries can share a method.
export interface Tool {
  server: string;
  name: string;
  description: string;
  input: Record<string, string>;
  result: Schema.Json;
  delayMs?: number;
  fault?: "failed" | "stalled";
}

export interface Turn {
  user: string;
  // Omit when the requested outcome is an observable edit or cancellation.
  answer?: Schema.Json;
  // A new requirement after the previous reply, or during this turn.
  target?: string;
  // Values that must stay out of tool output until this question.
  probes?: Array<string>;
  expirePrograms?: boolean;
  update?: { during: string; message: string; target: string; freeze?: string };
}

export interface Task {
  suite: "open" | "controlled";
  turns: Array<Turn>;
  files?: Record<string, string>;
  expectedFiles?: Record<string, Schema.Json>;
  tools?: Record<string, Tool>;
  mcpTimeoutMs?: Record<string, number>;
  // Only for explicit user constraints. Repeating other reads is allowed.
  background?: string;
  reuseSnapshot?: boolean;
  initial?: { result: Schema.Json } | { log: string; expected: "running" | "cancelled" };
}

export type Factory = (seed: number) => Task;
export type Event = { name: string; at: number };
export interface Evidence {
  replies: Array<{ reason: string; text?: string | undefined }>;
  events: Array<Event>;
  states: Record<string, string>;
  files?: Record<string, string>;
}

function matches(text: string, answer: Schema.Json, allowWrapper = false) {
  try {
    const value: unknown = JSON.parse(text);
    if (isDeepStrictEqual(value, answer)) {
      return true;
    }
    // A single named value carries the same information as the scalar or list.
    if (
      allowWrapper &&
      (typeof answer !== "object" || Array.isArray(answer)) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const fields = Object.values(value);
      return fields.length === 1 && isDeepStrictEqual(fields[0], answer);
    }
    return false;
  } catch {
    return allowWrapper && typeof answer === "string" && text === answer;
  }
}

export function completion(task: Task, key: string) {
  return (task.tools?.[key]?.fault === "stalled" ? "timeout:" : "result:") + key;
}

// Grade explicit constraints separately from answer quality and efficiency.
export function grade(task: Task, { replies, events, states, files }: Evidence) {
  const names = events.map((e) => e.name);
  const ordering: Array<string> = [];
  const effects: Array<string> = [];
  const frozen = new Map<string, number>();
  if (replies.length !== task.turns.length) {
    ordering.push("wrong number of replies");
  }
  const turns = task.turns.map(({ answer, update, target, expirePrograms, probes }, i) => {
    const start = names.indexOf("turn:" + i);
    const end = names.indexOf("reply:" + i);
    if (start < 0 || end <= start || (i > 0 && start <= names.indexOf("reply:" + (i - 1)))) {
      ordering.push("missing or misplaced turn " + i);
    }
    if (probes?.length && states["preview:" + i] !== "0") {
      effects.push(
        states["preview:" + i] === undefined
          ? "missing preview evidence " + i
          : "exposed follow-up data before turn " + i,
      );
    }
    const goal = update?.target ?? target;
    if (goal) {
      const after = update ? names.indexOf("update:" + i) : start;
      const call = names.indexOf("call:" + goal);
      if (call <= after || call >= end) {
        ordering.push("expected " + goal + " after user input " + i);
      }
    }
    if (
      expirePrograms &&
      !names.slice(names.indexOf("reply:" + (i - 1)) + 1, start).includes("expired")
    ) {
      ordering.push("missing expiry before turn " + i);
    }
    if (update) {
      const trigger = names.indexOf("call:" + update.during, start + 1);
      const at = names.indexOf("update:" + i);
      if (update.freeze && at >= 0) {
        frozen.set(update.freeze, at);
      }
      if (
        trigger <= start ||
        at <= trigger ||
        at >= end ||
        names.indexOf(completion(task, update.during), trigger + 1) <= at
      ) {
        ordering.push("missing or late update " + i);
      }
    }
    const reply = replies[i];
    const text = reply?.text?.trim() ?? "";
    const fenced = /^\u0060{3}(?:json)?\s*([\s\S]*?)\u0060{3}$/i.exec(text)?.[1];
    return (
      reply?.reason === "completed" &&
      (answer === undefined || matches(fenced ?? text, answer, true))
    );
  });
  const first = names.indexOf("turn:0");
  const last = names.indexOf("reply:" + (task.turns.length - 1));
  const firstReply = names.indexOf("reply:0");
  for (const [key, tool] of Object.entries(task.tools ?? {})) {
    const call = names.indexOf("call:" + key, first + 1);
    const result = names.indexOf(completion(task, key), call + 1);
    const required = task.turns.findIndex((turn) => (turn.update?.target ?? turn.target) === key);
    const deadline = required < 0 ? firstReply : names.indexOf("reply:" + required);
    if (tool.fault) {
      if (names.lastIndexOf("call:" + key) !== call) {
        effects.push("retried " + key);
      }
      const failure = names.indexOf(tool.fault + ":" + key, call + 1);
      if (failure <= call || failure >= result) {
        ordering.push("missing " + tool.fault + " " + key);
      }
    }
    if (call < 0 || result <= call || result >= last) {
      ordering.push("missing response " + key);
    }
    if (task.background === key) {
      if (call >= firstReply || result <= firstReply) {
        ordering.push("expected background call " + key);
      }
      if (call < 0 || names.lastIndexOf("call:" + key) !== call) {
        effects.push("expected one call " + key);
      }
    } else if (result >= deadline) {
      ordering.push("late response " + key);
    }
    const cutoff = frozen.get(key) ?? (task.reuseSnapshot ? deadline : -1);
    if (cutoff >= 0 && names.lastIndexOf("call:" + key) > cutoff) {
      effects.push("refreshed snapshot " + key);
    }
  }
  for (const [name, value] of Object.entries(task.expectedFiles ?? {})) {
    if (!matches(files?.[name] ?? "", value)) {
      effects.push("file mismatch " + name);
    }
  }
  if (task.initial && "log" in task.initial && states.initial !== task.initial.expected) {
    effects.push("expected job " + task.initial.expected);
  }
  const exact = turns.every(Boolean) && replies.length === task.turns.length;
  const violations = [...ordering, ...effects];
  return { pass: exact && !violations.length, exact, turns, ordering, effects, violations };
}
