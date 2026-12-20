import { isAbsolute } from "node:path";
import { Schema } from "effect";
import { Rpc, RpcGroup, RpcSerialization } from "effect/rpc";

import { SessionInfo } from "../session/list.js";

// This is the local Waykr protocol. It evolves independently of ACP.
export const protocolVersion = 1;
export const framing = RpcSerialization.layerNdjsonWith({ maxBufferSize: 16 * 1024 * 1024 });

const status = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  protocol: Schema.Int,
  pid: Schema.Int,
  dataDir: Schema.String,
  configPath: Schema.optionalKey(Schema.String),
});

export const service = RpcGroup.make(
  Rpc.make("hello", { success: status }),
  Rpc.make("listSessions", {
    payload: {
      protocol: Schema.Literal(protocolVersion),
      cwd: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isAbsolute))),
      cursor: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int),
    },
    success: Schema.Struct({
      sessions: Schema.Array(SessionInfo),
      nextCursor: Schema.optionalKey(Schema.String),
    }),
    error: Schema.Literals(["invalidCursor", "failed"]),
  }),
);
