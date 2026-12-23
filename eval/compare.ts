import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";

const row = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  task: Schema.String,
  spec: Schema.String,
  seed: Schema.Natural,
  iteration: Schema.Natural,
  timeoutMs: Schema.Natural,
  maxRequests: Schema.Natural,
  pass: Schema.Boolean,
  exact: Schema.Boolean,
  violations: Schema.Array(Schema.String),
  suite: Schema.Literals(["controlled", "open"]),
  repeatedCalls: Schema.Natural,
  invalidCalls: Schema.Natural,
  peakMcp: Schema.Natural,
  decisions: Schema.Natural,
  toolCalls: Schema.Natural,
  unknownUsage: Schema.Natural,
  tokens: Schema.Struct({
    input: Schema.Natural,
    cacheRead: Schema.Natural,
    cacheWrite: Schema.Natural,
    output: Schema.Natural,
    total: Schema.Natural,
  }),
  reactions: Schema.Array(Schema.NullOr(Schema.Struct({ decisions: Schema.Natural }))),
  elapsedMs: Schema.Number,
});
type Row = typeof row.Type;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(row));

export function readTrials(dir: string) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => decode(readFileSync(join(dir, name), "utf8")));
}

function index(rows: Array<Row>) {
  const keyed = new Map<string, Row>();
  for (const r of rows) {
    const key = JSON.stringify([r.suite, r.task, r.spec, r.seed, r.iteration]);
    if (keyed.has(key)) {
      throw new Error("Duplicate trial " + key);
    }
    keyed.set(key, r);
  }
  return keyed;
}

function totals(rows: Array<Row>) {
  const sum = (get: (r: Row) => number) => rows.reduce((acc, r) => acc + get(r), 0);
  const elapsed = rows.map((r) => r.elapsedMs).sort((a, b) => a - b);
  const low = elapsed[Math.floor((rows.length - 1) / 2)];
  const high = elapsed[Math.floor(rows.length / 2)];
  const changes = rows.flatMap((r) => r.reactions);
  return {
    trials: rows.length,
    passed: rows.filter((r) => r.pass).length,
    exactAnswers: rows.filter((r) => r.exact).length,
    noViolations: rows.filter((r) => r.violations.length === 0).length,
    repeatedCalls: sum((r) => r.repeatedCalls),
    invalidCalls: sum((r) => r.invalidCalls),
    parallelTrials: rows.filter((r) => r.peakMcp > 1).length,
    decisions: sum((r) => r.decisions),
    calls: sum((r) => r.toolCalls),
    updates: changes.length,
    actedOnFirstDecision: changes.filter((r) => r?.decisions === 1).length,
    actedOnFirstDecisionAndPassed: sum((r) =>
      r.pass ? r.reactions.filter((change) => change?.decisions === 1).length : 0,
    ),
    actedBeforeDecision: changes.filter((r) => r?.decisions === 0).length,
    tokens: sum((r) => r.tokens.total),
    uncachedInput: sum((r) => r.tokens.input),
    cacheRead: sum((r) => r.tokens.cacheRead),
    cacheWrite: sum((r) => r.tokens.cacheWrite),
    output: sum((r) => r.tokens.output),
    unknownUsage: sum((r) => r.unknownUsage),
    medianMs: low === undefined || high === undefined ? null : (low + high) / 2,
  };
}

// Keep failed trials in the primary comparison. A second paired view prevents
// an early failure from looking like a saving on successfully completed work.
export function compare(before: Array<Row>, after: Array<Row>) {
  const setup = new Set(
    [...before, ...after].map((r) =>
      JSON.stringify([r.provider, r.model, r.effort, r.timeoutMs, r.maxRequests]),
    ),
  );
  const first = before[0];
  if (!first || setup.size !== 1) {
    throw new Error("Use one provider, model, effort and set of limits per comparison");
  }
  const a = index(before);
  const b = index(after);
  if (a.size !== b.size) {
    throw new Error("Different trial counts");
  }
  const pairs = Array.from(a, ([key, left]) => {
    const right = b.get(key);
    if (!right) {
      throw new Error("Unmatched task definition or input " + key);
    }
    return { left, right };
  });
  const common = pairs.filter(({ left, right }) => left.pass && right.pass);
  const complete = common.filter(({ left, right }) => !left.unknownUsage && !right.unknownUsage);
  function summarize(selected: typeof pairs) {
    return Object.fromEntries(
      ["open", "controlled"].map((suite) => {
        const cases = selected.filter((p) => p.left.suite === suite);
        const scores = (rows: Array<Row>) =>
          suite === "controlled"
            ? { trials: rows.length, passed: rows.filter((r) => r.pass).length }
            : totals(rows);
        return [
          suite,
          { before: scores(cases.map((p) => p.left)), after: scores(cases.map((p) => p.right)) },
        ];
      }),
    );
  }
  const changed = pairs.flatMap(({ left, right }) =>
    left.pass === right.pass
      ? []
      : [
          {
            task: left.task,
            seed: left.seed,
            iteration: left.iteration,
            passedAfter: right.pass,
          },
        ],
  );
  return {
    provider: first.provider,
    model: first.model,
    effort: first.effort,
    timeoutMs: first.timeoutMs,
    maxRequests: first.maxRequests,
    all: summarize(pairs),
    passedBoth: summarize(common),
    passedBothWithUsage: summarize(complete),
    changed,
  };
}
