import { Schema } from "effect";

const name = Schema.NonEmptyString.check(Schema.isTrimmed());
const limit = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)));

export const Auth = Schema.Union([
  Schema.Struct({ type: Schema.Literal("api-key") }),
  Schema.Struct({ type: Schema.Literal("chatgpt"), account: limit }),
]);

export const sessionDefaults = {
  auth: Schema.optionalKey(Auth),
  model: Schema.optionalKey(Schema.Struct({ provider: name, id: name })),
  discovery: Schema.optionalKey(
    Schema.Struct({
      agentsMd: Schema.optionalKey(Schema.Boolean),
      skills: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  limits: Schema.optionalKey(
    Schema.Struct({
      maxQuickJS: limit,
      maxProcesses: limit,
      maxMcp: limit,
      reservedSlotTimeoutMs: limit,
      maxRecords: limit,
      maxResultBytes: limit,
      resultBytes: limit,
      historyBytes: limit,
    }),
  ),
};
