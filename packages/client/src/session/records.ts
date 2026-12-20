import { Schema } from "effect";

const usage = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  cacheWrite1h: Schema.optionalKey(Schema.Finite),
  reasoning: Schema.optionalKey(Schema.Finite),
  imageOutput: Schema.optionalKey(Schema.Finite),
  totalTokens: Schema.Finite,
  cost: Schema.Struct({
    input: Schema.Finite,
    output: Schema.Finite,
    cacheRead: Schema.Finite,
    cacheWrite: Schema.Finite,
    total: Schema.Finite,
    totalFromProvider: Schema.optionalKey(Schema.Boolean),
  }),
});

export const RunStart = Schema.Struct({
  runId: Schema.String,
  sessionId: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  startedAt: Schema.Int,
  afterSequence: Schema.Int,
  timeoutMs: Schema.optionalKey(Schema.Int),
});
export type RunStart = typeof RunStart.Type;

export const RunStats = Schema.Struct({
  endedAt: Schema.Int,
  throughSequence: Schema.Int,
  requests: Schema.Int,
  retries: Schema.Int,
  toolCalls: Schema.Int,
  compactions: Schema.Int,
  usage,
});
export type RunStats = typeof RunStats.Type;

const text = Schema.Literals(["completed", "length"]);
const failure = Schema.Literals(["provider_error", "compaction_error", "storage_error"]);
const cancelled = Schema.Literals(["aborted", "timeout"]);
export const Stop = Schema.Union([text, failure, cancelled]);

export type Outcome =
  | { reason: typeof text.Type; text: string }
  | { reason: typeof failure.Type; error: string }
  | { reason: typeof cancelled.Type };

const finished = { ...RunStart.fields, ...RunStats.fields };
export const RunResult = Schema.Union([
  Schema.Struct({ ...finished, reason: text, text: Schema.String }),
  Schema.Struct({ ...finished, reason: failure, error: Schema.String }),
  Schema.Struct({ ...finished, reason: cancelled }),
]);
export type RunResult = typeof RunResult.Type;

export const RunRecord = Schema.Union([
  Schema.Struct({ ...RunStart.fields, reason: Schema.Literals(["running", "interrupted"]) }),
  Schema.Struct({ ...finished, reason: Stop }),
]);
export type RunRecord = typeof RunRecord.Type;

const conversation = {
  purpose: Schema.Literal("conversation"),
  attempt: Schema.Int,
  maxTokens: Schema.optionalKey(Schema.Never),
};
const summary = { purpose: Schema.Literal("summary"), attempt: Schema.Int, maxTokens: Schema.Int };
const request = { runId: Schema.String, index: Schema.Int, startedAt: Schema.Int };
const spec = Schema.Union([Schema.Struct(conversation), Schema.Struct(summary)]);
export type RequestSpec = typeof spec.Type;

export const RequestStart = Schema.Union([
  Schema.Struct({ ...conversation, ...request }),
  Schema.Struct({ ...summary, ...request }),
]);
export type RequestStart = typeof RequestStart.Type;

const response = {
  endedAt: Schema.Int,
  stopReason: Schema.Literals([
    "pending",
    "stop",
    "length",
    "toolUse",
    "error",
    "aborted",
    "deferred",
  ]),
  usage: Schema.optionalKey(usage),
  responseModel: Schema.optionalKey(Schema.String),
  httpResponses: Schema.Int,
  lastHttpStatus: Schema.optionalKey(Schema.Int),
};
export const RequestRecord = Schema.Union([
  Schema.Struct({ ...conversation, ...request, ...response }),
  Schema.Struct({ ...summary, ...request, ...response }),
]);
export type RequestRecord = typeof RequestRecord.Type;
