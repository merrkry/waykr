import { isAbsolute } from "node:path";
import { Schema } from "effect";
import { Rpc, RpcGroup, RpcSerialization } from "effect/rpc";
import { sessionDefaults } from "../session/settings.js";
import { SessionErrorCode } from "../session/error.js";
import { RequestRecord, RunRecord, RunResult } from "../session/records.js";
import { MessageContent, Progress, TranscriptEvent } from "../session/events.js";
import { ExecutionInfo } from "../session/executions.js";
import { SessionInfo } from "../session/list.js";

// This is the local Waykr protocol. It evolves independently of ACP.
export const protocolVersion = 10;
const maxBufferSize = 16 * 1024 * 1024;
export const framing = RpcSerialization.layerNdjsonWith({ maxBufferSize });

// The NDJSON decoder counts string code units. Leave room for the RPC envelope
// so a large event fails just its request instead of breaking the shared socket.
export function fitsFrame(payload: object) {
  return JSON.stringify(payload).length <= maxBufferSize - 4096;
}

const protocol = Schema.Literal(protocolVersion);
const directory = Schema.String.check(Schema.makeFilter(isAbsolute));

const status = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  protocol: Schema.Int,
  pid: Schema.Int,
  dataDir: Schema.String,
  configPath: Schema.optionalKey(Schema.String),
  configuredDiscovery: sessionDefaults.discovery,
  // Optional for servers that predate usage reporting. A snapshot at hello.
  resourceUsage: Schema.optionalKey(
    Schema.Struct({
      running: Schema.Int,
      reservedSlotInUse: Schema.Boolean,
      waitingVMs: Schema.Int,
      activeVmBytes: Schema.Int,
      snapshotBytes: Schema.Int,
      replyBytes: Schema.Int,
      historyBytes: Schema.Int,
      resultBytes: Schema.Int,
    }),
  ),
});

export const SessionSettings = Schema.Struct({
  ...sessionDefaults,
  systemPrompt: Schema.optionalKey(Schema.String),
  processEnv: Schema.Record(Schema.String, Schema.String),
});

const handle = Schema.String.check(Schema.isUUID(4));
export const OnDisconnect = Schema.Literals(["close", "detach"]);
const opened = Schema.Struct({ handle, sessionId: Schema.String, cwd: directory });
const reference = { protocol, handle };
const error = Schema.Union([
  SessionErrorCode,
  Schema.Literals(["signInRequired", "failed", "cancelled", "invalidInput", "tooLarge"]),
]);
export type Failure = typeof error.Type;

export const Execution = Schema.Struct({
  ...reference,
  mode: Schema.Literals(["run", "submit", "steer"]),
  input: MessageContent,
  idempotencyKey: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(Schema.Int),
  events: Schema.Boolean,
  aborted: Schema.Boolean,
});
export type Execution = typeof Execution.Type;

export const Frame = Schema.TaggedUnion({
  Ready: { operation: handle },
  Receipt: { messageId: Schema.String, runId: Schema.String, pending: Schema.Boolean },
  Event: { runId: Schema.String, progress: Progress },
  Result: { result: RunResult },
});
export type Frame = typeof Frame.Type;

const cache = {
  promptTokens: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  hitRate: Schema.optional(Schema.Finite),
};

const cacheStats = Schema.Struct({
  ...cache,
  requests: Schema.Int,
  longestHitGapMs: Schema.optional(Schema.Finite),
  estimatedRemainingMs: Schema.optional(Schema.Finite),
  recent: Schema.Array(
    Schema.Struct({
      ...cache,
      provider: Schema.String,
      model: Schema.String,
      startedAt: Schema.Int,
      gapMs: Schema.optional(Schema.Finite),
      estimatedTtlMs: Schema.optional(Schema.Finite),
    }),
  ),
});

export const service = RpcGroup.make(
  Rpc.make("hello", { success: status }),
  Rpc.make("listSessions", {
    payload: {
      protocol,
      cwd: Schema.optionalKey(directory),
      cursor: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int),
    },
    success: Schema.Struct({
      sessions: Schema.Array(SessionInfo),
      nextCursor: Schema.optionalKey(Schema.String),
    }),
    error,
  }),
  Rpc.make("createSession", {
    payload: { protocol, cwd: directory, settings: SessionSettings, onDisconnect: OnDisconnect },
    success: opened,
    error,
  }),
  Rpc.make("resumeSession", {
    payload: {
      protocol,
      sessionId: Schema.String,
      cwd: Schema.optionalKey(directory),
      settings: SessionSettings,
      onDisconnect: OnDisconnect,
    },
    success: opened,
    error,
  }),
  Rpc.make("forkSession", {
    payload: {
      protocol,
      sessionId: Schema.String,
      throughSequence: Schema.optionalKey(Schema.Int),
      cwd: Schema.optionalKey(directory),
      settings: SessionSettings,
      onDisconnect: OnDisconnect,
    },
    success: opened,
    error,
  }),
  Rpc.make("attachSession", {
    payload: { protocol, sessionId: Schema.String, onDisconnect: OnDisconnect },
    success: opened,
    error,
  }),
  Rpc.make("detachSession", { payload: reference, error }),
  Rpc.make("currentRunId", { payload: reference, success: Schema.NullOr(Schema.String), error }),
  Rpc.make("waitForRun", {
    payload: { ...reference, runId: Schema.String },
    success: Schema.NullOr(RunRecord),
    error,
  }),
  Rpc.make("transcript", { payload: reference, success: TranscriptEvent, stream: true, error }),
  Rpc.make("execute", { payload: Execution, success: Frame, stream: true, error }),
  Rpc.make("control", {
    payload: { ...reference, operation: handle, action: Schema.Literals(["ack", "cancel"]) },
    error,
  }),
  Rpc.make("abort", { payload: { ...reference, runId: Schema.optionalKey(Schema.String) }, error }),
  Rpc.make("steer", { payload: { ...reference, content: Schema.String }, error }),
  Rpc.make("executions", {
    payload: { ...reference, watch: Schema.Array(Schema.Int) },
    success: Schema.Array(ExecutionInfo),
    error,
  }),
  Rpc.make("cancelExecution", {
    payload: { ...reference, id: Schema.Int },
    success: Schema.Boolean,
    error,
  }),
  Rpc.make("cacheStats", { payload: reference, success: cacheStats, error }),
  Rpc.make("getRun", {
    payload: { ...reference, runId: Schema.String },
    success: Schema.NullOr(RunRecord),
    error,
  }),
  Rpc.make("getRequests", {
    payload: { ...reference, runId: Schema.String, after: Schema.Int, limit: Schema.Int },
    success: Schema.Array(RequestRecord),
    error,
  }),
  Rpc.make("closeSession", { payload: reference, error }),
  Rpc.make("deleteSession", { payload: { protocol, sessionId: Schema.String }, error }),
  Rpc.make("disconnect", { payload: { protocol }, error }),
);
