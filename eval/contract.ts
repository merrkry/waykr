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
}

export interface Turn {
  user: string;
  // Omit when the requested outcome is an observable edit or cancellation.
  answer?: Schema.Json;
  update?: { during: string; message: string; target: string };
}

export interface Task {
  suite: "open" | "controlled";
  turns: Array<Turn>;
  files?: Record<string, string>;
  expectedFiles?: Record<string, Schema.Json>;
  tools?: Record<string, Tool>;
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

// Grade observable work. Catalog lookups, retries, language and number of
// model requests do not determine correctness.
export function grade(task: Task, { replies, events, states, files }: Evidence) {
  const names = events.map((e) => e.name);
  const violations: Array<string> = [];
  if (replies.length !== task.turns.length) {
    violations.push("wrong number of replies");
  }
  const turns = task.turns.map(({ answer, update }, i) => {
    const start = names.indexOf("turn:" + i);
    const end = names.indexOf("reply:" + i);
    if (start < 0 || end <= start || (i > 0 && start <= names.indexOf("reply:" + (i - 1)))) {
      violations.push("missing or misplaced turn " + i);
    }
    if (update) {
      const trigger = names.indexOf("call:" + update.during, start + 1);
      const at = names.indexOf("update:" + i);
      if (
        trigger <= start ||
        at <= trigger ||
        at >= end ||
        names.indexOf("result:" + update.during, trigger + 1) <= at
      ) {
        violations.push("missing or late update " + i);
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
  for (const key of Object.keys(task.tools ?? {})) {
    const call = names.indexOf("call:" + key, first + 1);
    const result = names.indexOf("result:" + key, call + 1);
    if (call < 0 || result <= call || result >= last) {
      violations.push("missing response " + key);
    }
    if (task.background === key) {
      if (call >= firstReply || result <= firstReply || names.lastIndexOf("call:" + key) !== call) {
        violations.push("expected one background call " + key);
      }
    } else if (result >= firstReply) {
      violations.push("late response " + key);
    }
    if (task.reuseSnapshot && names.lastIndexOf("call:" + key) > firstReply) {
      violations.push("refreshed snapshot " + key);
    }
  }
  for (const [name, value] of Object.entries(task.expectedFiles ?? {})) {
    if (!matches(files?.[name] ?? "", value)) {
      violations.push("file mismatch " + name);
    }
  }
  if (task.initial && "log" in task.initial && states.initial !== task.initial.expected) {
    violations.push("expected job " + task.initial.expected);
  }
  const exact = turns.every(Boolean) && replies.length === task.turns.length;
  return { pass: exact && !violations.length, exact, turns, violations };
}
