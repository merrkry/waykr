import { controlled } from "./controlled.js";
import { open } from "./open.js";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Effect, Schema } from "effect";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { platform } from "@waykr/agent/platform";
import { resolveDataDir } from "#agent/config.js";
import { builtInModels, prepareProvider } from "#agent/providers.js";
import type { Provider } from "#agent/providers.js";
import { compare, readTrials } from "./compare.js";
import { grade } from "./contract.js";
import type { Factory, Task } from "./contract.js";
import { summarize } from "./report.js";
import { defaultOutput, evaluate, prompt, updatePrompt } from "./run.js";

const { values: options } = parseArgs({
  options: {
    help: { type: "boolean", short: "h" },
    compare: { type: "string", multiple: true },
    export: { type: "boolean" },
    grade: { type: "string" },
    list: { type: "boolean" },
    suite: { type: "string", multiple: true },
    task: { type: "string", multiple: true },
    provider: { type: "string" },
    model: { type: "string" },
    upstream: { type: "string" },
    effort: { type: "string", default: "low" },
    seed: { type: "string", multiple: true },
    repeat: { type: "string", default: "1" },
    out: { type: "string" },
    trace: { type: "boolean" },
    "timeout-ms": { type: "string", default: "90000" },
    "max-requests": { type: "string", default: "10" },
  },
});
const suites: Record<string, Record<string, Factory>> = { open, controlled };
const all: Record<string, Factory> = { ...open, ...controlled };
const selected: Record<string, Factory> = {};
const listing = !options.export && (options.list || !options.provider);
for (const name of options.suite ?? [options.task || listing ? "all" : "open"]) {
  if (name !== "all" && !Object.hasOwn(suites, name)) {
    throw Error("Unknown suite " + name);
  }
  Object.assign(selected, name === "all" ? all : suites[name]);
}
const cases = (options.task ?? Object.keys(selected)).map((name) => {
  const build = selected[name];
  if (!Object.hasOwn(selected, name) || !build) {
    throw Error("Unknown task " + name);
  }
  return { name, build };
});
function number(value: string, min = 1, max = 1_000_000) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error("Invalid number " + value);
  }
  return n;
}
const seeds = (options.seed ?? ["17"]).map((s) => number(s, 0, 9999));
const repeat = number(options.repeat, 1, 1000);
const timeoutMs = number(options["timeout-ms"]);
const maxRequests = number(options["max-requests"]);

function fingerprint(task: Task) {
  return createHash("sha256").update(JSON.stringify(task)).digest("hex");
}

// Only external evidence crosses this boundary. Expected results are always
// reconstructed locally, even when the file contains a previous score.
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      task: Schema.String,
      seed: Schema.Int,
      spec: Schema.String,
      observed: Schema.Struct({
        evidence: Schema.Struct({
          replies: Schema.mutable(
            Schema.Array(
              Schema.Struct({
                reason: Schema.String,
                text: Schema.optionalKey(Schema.String),
              }),
            ),
          ),
          events: Schema.mutable(
            Schema.Array(Schema.Struct({ name: Schema.String, at: Schema.Number })),
          ),
          states: Schema.Record(Schema.String, Schema.String),
          files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        }),
      }),
    }),
  ),
);

async function regrade(path: string) {
  const input = path === "-" ? process.stdin : createReadStream(path);
  let count = 0;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) {
      continue;
    }
    const { task, seed, spec, observed } = decodeRecord(line);
    const build = all[task];
    if (!Object.hasOwn(all, task) || !build || seed < 0 || seed > 9999) {
      throw new Error("Unknown task or invalid seed");
    }
    const definition = build(seed);
    if (fingerprint(definition) !== spec) {
      throw new Error("Task definition changed for " + task + " at seed " + seed);
    }
    const result = grade(definition, observed.evidence);
    process.stdout.write(JSON.stringify({ task, seed, spec, ...result }) + "\n");
    if (!result.pass) {
      process.exitCode = 1;
    }
    count++;
  }
  if (!count) {
    throw new Error("No records to grade");
  }
}

async function provider(): Promise<Provider> {
  const name = options.provider;
  if (name !== "opencode-go" && name !== "openrouter" && name !== "chatgpt") {
    throw new Error("Choose opencode-go, openrouter or chatgpt");
  }
  const chat = name === "chatgpt";
  const models = builtInModels();
  if (!options.model) {
    throw new Error("Specify --model");
  }
  const model = models.getModel(chat ? "openai" : name, options.model);
  if (!model) {
    throw new Error("Unknown model");
  }
  const reasoning = options.effort;
  if (
    reasoning !== "low" &&
    reasoning !== "medium" &&
    reasoning !== "high" &&
    reasoning !== "max"
  ) {
    throw new Error("Choose low, medium, high or max effort");
  }
  if (reasoning === "max" && !getSupportedThinkingLevels(model).includes(reasoning)) {
    throw new Error("Model does not support max effort");
  }
  const inference: Provider["inference"] = { reasoning };
  if (options.upstream !== undefined) {
    inference.openRouterUpstream = options.upstream;
  }
  if (!chat) {
    const variable = name === "openrouter" ? "OPENROUTER_API_KEY" : "OPENCODE_API_KEY";
    const key = process.env[variable];
    if (!key) {
      throw new Error("Set " + variable);
    }
    inference.apiKey = key;
  }
  const dir = chat
    ? await Effect.runPromise(resolveDataDir().pipe(Effect.provide(platform)))
    : undefined;
  const prepared = await Effect.runPromise(
    prepareProvider(model, inference, chat ? { type: "chatgpt" } : undefined, dir, fetch),
  );
  return { ...prepared, models, inference };
}

async function main() {
  if (options.help) {
    process.stdout
      .write(`mise run eval -- [--list | --export] [--suite NAME] [--task NAME] [--seed N]
mise run eval -- --grade FILE
mise run eval -- --compare BEFORE_DIR --compare AFTER_DIR
mise run eval -- --provider NAME --model ID [--effort low|medium|high|max] [--repeat N]
                 [--upstream SLUG]
                 [--task NAME] [--seed N] [--out NEW_DIR] [--trace]
                 [--timeout-ms 90000] [--max-requests 10]

Runs and exports default to --suite open. Use --suite controlled for API checks
or --suite all for both. Repeat --task and --seed to select multiple cases.
Open runs require WAYKR_EVAL_SANDBOX. See eval/README.md for setup.
Runs save private per-trial history databases and results under the Waykr data
directory or a new --out directory. --trace also includes scripts and tool output
in the JSON results. Use --grade - to read JSON Lines from stdin.
`);
    return;
  }
  if (options.compare) {
    const [before, after] = options.compare;
    if (!before || !after || options.compare.length !== 2) {
      throw new Error("Specify --compare BEFORE_DIR --compare AFTER_DIR");
    }
    const summary = compare(readTrials(before), readTrials(after));
    process.stdout.write(JSON.stringify(summary) + "\n");
    return;
  }
  if (options.grade !== undefined) {
    return regrade(options.grade);
  }
  if (options.export) {
    for (const seed of seeds) {
      for (const { name, build } of cases) {
        const definition = build(seed);
        const messages = definition.turns.map((turn, i) => ({
          user: prompt(definition, i),
          ...(turn.update && {
            update: {
              when: "call:" + turn.update.during,
              message: updatePrompt(turn.update.message),
            },
          }),
        }));
        const spec = fingerprint(definition);
        process.stdout.write(
          JSON.stringify({ task: name, seed, spec, messages, definition }) + "\n",
        );
      }
    }
    return;
  }
  if (listing) {
    for (const [name, group] of Object.entries(suites)) {
      for (const task of cases) {
        if (Object.hasOwn(group, task.name)) {
          process.stdout.write(name + " " + task.name + "\n");
        }
      }
    }
    return;
  }
  if (
    new Set(seeds).size !== seeds.length ||
    new Set(cases.map((t) => t.name)).size !== cases.length
  ) {
    throw new Error("Use --repeat for repetitions");
  }
  if (!process.env.WAYKR_EVAL_SANDBOX && cases.some(({ name }) => Object.hasOwn(open, name))) {
    throw new Error("Open tasks require WAYKR_EVAL_SANDBOX. See eval/README.md.");
  }
  const settings = await provider();
  const out =
    options.out ?? (await Effect.runPromise(defaultOutput().pipe(Effect.provide(platform))));
  mkdirSync(out, { mode: 0o700 });
  process.stderr.write(`Evaluation results: ${out}\n`);
  let failed = 0;
  for (const seed of seeds) {
    for (let i = 0; i < repeat; i++) {
      for (const { name, build } of cases) {
        const task = build(seed);
        const spec = fingerprint(task);
        const trial = [name, seed, i].join(".");
        const result = await evaluate(task, settings, {
          trialDir: join(out, trial),
          timeoutMs,
          maxRequests,
          trace: !!options.trace,
        });
        const row = {
          provider: options.provider,
          model: settings.model.id,
          effort: options.effort,
          upstream: settings.inference?.openRouterUpstream,
          timeoutMs,
          maxRequests,
          seed,
          iteration: i,
          task: name,
          suite: task.suite,
          spec,
          ...summarize(task, result),
        };
        const { trace, jobs, runs: _runs, database, ...observed } = result;
        const record = { ...row, observed, ...(options.trace && { trace, jobs }) };
        writeFileSync(join(out, trial + ".json"), JSON.stringify(record) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
        process.stdout.write(JSON.stringify({ ...row, database }) + "\n");
        if (!row.pass) {
          failed++;
        }
        if (
          row.reasons.some((reason) =>
            ["provider_error", "storage_error", "compaction_error"].includes(reason),
          )
        ) {
          throw new Error(
            "Infrastructure failure. Inspect HTTP status and request metadata before continuing.",
          );
        }
      }
    }
  }
  if (failed) {
    process.exitCode = 1;
  }
}
await main();
