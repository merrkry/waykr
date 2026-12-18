import { Effect, Schema } from "effect";
import { historySchema } from "../session/store.js";
import type { SessionStore } from "../session/store.js";
import { binding } from "./backend.js";

const parameters = Schema.Array(Schema.Union([Schema.Null, Schema.String, Schema.Finite]));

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
