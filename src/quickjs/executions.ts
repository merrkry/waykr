import { Effect, Schema } from "effect";
import type { NextOptions } from "../execution/consumer.js";
import { invalid } from "../execution/history.js";
import type { makeSupervisor } from "../execution/supervisor.js";
import { WithBytes, binding, type Bindings } from "./backend.js";
import type { Program } from "./vm.js";

const Spawn = Schema.Struct({
  runtime: Schema.Literal("quickjs"),
  code: Schema.String,
  input: Schema.optionalKey(Schema.Json),
});
export const Next = Schema.Struct({
  waitMs: Schema.optionalKey(Schema.Natural),
  maxBytes: Schema.optionalKey(Schema.Natural),
});
const Observe = Schema.Struct({
  ...Next.fields,
  offset: Schema.optionalKey(Schema.Natural),
});
const IdArgs = Schema.Tuple([Schema.Natural]);

type Supervisor = Effect.Success<ReturnType<typeof makeSupervisor>>;

export const nextUpdate = Effect.fnUntraced(function* (
  session: Pick<Supervisor, "next" | "result">,
  id: number,
  options: NextOptions,
) {
  const update = yield* session.next(id, options);
  if (update.kind !== "process" || !update.resultAvailable) return update;
  const result = yield* session.result(id);
  if (result.status === "failed" && result.error.type === "json")
    return { ...update, error: result.error.value };
  if (result.status !== "succeeded") return update;
  const exit = result.value.value;
  if (exit && typeof exit === "object") {
    if ("exitCode" in exit) return { ...update, exitCode: exit.exitCode };
    if ("signal" in exit) return { ...update, signal: exit.signal };
  }
  return yield* invalid("Unexpected process result");
});

export function executionBindings(
  supervisor: Pick<Supervisor, "result" | "list" | "cancel" | "release" | "observe" | "next">,
  start: (program: Program) => Effect.Effect<number, Error>,
): Bindings {
  return {
    "execution.spawn": binding(Schema.Tuple([Spawn]), ([{ code, input }]) =>
      start({ code, input: input ?? null }),
    ),
    "execution.outcome": binding(IdArgs, ([id]) =>
      Effect.map(supervisor.result(id), (result) => {
        if (result.status === "cancelled") return result;
        const payload = result.status === "failed" ? result.error : result.value;
        const metadata = { status: result.status };
        return payload.type === "bytes"
          ? new WithBytes(metadata, payload.value)
          : { ...metadata, data: payload.value };
      }),
    ),
    "execution.next": binding(Schema.Tuple([Schema.Natural, Next]), ([id, options]) =>
      nextUpdate(supervisor, id, options),
    ),
    "execution.observe": binding(Schema.Tuple([Schema.Natural, Observe]), ([id, options]) =>
      Effect.map(supervisor.observe(id, options), ({ output, ...summary }) => {
        if (!output) return summary;
        const { data, ...range } = output;
        return new WithBytes({ ...summary, output: range }, data);
      }),
    ),
    "execution.cancel": binding(IdArgs, ([id]) => Effect.as(supervisor.cancel(id), null)),
    "execution.release": binding(IdArgs, ([id]) => Effect.as(supervisor.release(id), null)),
    list: binding(Schema.Tuple([]), () => supervisor.list()),
  };
}
