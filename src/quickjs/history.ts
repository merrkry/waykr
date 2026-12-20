import { Effect, Schema } from "effect";
import { historySchema, parameters } from "../session/history.js";
import type { SessionStore } from "../session/store.js";
import { binding } from "./backend.js";

export function historyBindings(store: SessionStore, sessionId: string) {
  return {
    "history.schema": binding(Schema.Tuple([]), () =>
      Effect.succeed({ sessionId, sql: historySchema }),
    ),
    "history.query": binding(
      Schema.Tuple([Schema.String, Schema.optionalKey(parameters)]),
      ([sql, params]) => store.query(sql, params),
    ),
  };
}
