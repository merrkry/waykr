import { isAbsolute } from "node:path";
import { Schema } from "effect";
import { Rpc, RpcGroup, RpcSerialization } from "effect/rpc";
import { Config } from "../config.js";
import { SessionErrorCode } from "../session/error.js";
import { TranscriptEvent } from "../session/events.js";
import { SessionInfo } from "../session/list.js";

// This is the local Waykr protocol. It evolves independently of ACP.
export const protocolVersion = 2;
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
});

export const SessionSettings = Schema.Struct({
  model: Config.fields.model,
  auth: Config.fields.auth,
  discovery: Config.fields.discovery,
  limits: Config.fields.limits,
  systemPrompt: Schema.optionalKey(Schema.String),
  processEnv: Schema.Record(Schema.String, Schema.String),
});

const handle = Schema.String.check(Schema.isUUID(4));
const opened = Schema.Struct({ handle, sessionId: Schema.String, cwd: directory });
const reference = { protocol, handle };
const error = Schema.Union([SessionErrorCode, Schema.Literals(["signInRequired", "failed"])]);
export type Failure = typeof error.Type;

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
    payload: { protocol, cwd: directory, settings: SessionSettings },
    success: opened,
    error,
  }),
  Rpc.make("resumeSession", {
    payload: {
      protocol,
      sessionId: Schema.String,
      cwd: Schema.optionalKey(directory),
      settings: SessionSettings,
    },
    success: opened,
    error,
  }),
  Rpc.make("transcript", { payload: reference, success: TranscriptEvent, stream: true, error }),
  Rpc.make("closeSession", { payload: reference, error }),
  Rpc.make("closeSessions", { payload: { protocol }, error }),
);
