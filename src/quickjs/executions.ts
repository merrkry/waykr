import { Effect, Schema } from "effect";
import type { makeSupervisor } from "../execution/supervisor.js";
import { WithBytes, type Bindings } from "./backend.js";
import type { Program } from "./vm.js";

const Spawn = Schema.Struct({
  runtime: Schema.Literal("quickjs"),
  code: Schema.String,
  input: Schema.optionalKey(Schema.Json),
});
const Observe = Schema.Struct({
  waitMs: Schema.optionalKey(Schema.Natural),
  maxBytes: Schema.optionalKey(Schema.Natural),
  offset: Schema.optionalKey(Schema.Natural),
});
const IdArgs = Schema.Tuple([Schema.Natural]);

function binding<A>(
  schema: Schema.Decoder<A>,
  handler: (args: A) => Effect.Effect<Schema.Json | WithBytes, Error>,
) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (args: Schema.Json[]) => Effect.flatMap(decode(args), handler);
}

type Supervisor = Effect.Success<ReturnType<typeof makeSupervisor>>;

export function executionBindings(
  supervisor: Pick<Supervisor, "result" | "list" | "cancel" | "release" | "observe">,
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
