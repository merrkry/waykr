import { Effect, Schema } from "effect";
import type { NextOptions } from "../execution/consumer.js";
import { collectBytes } from "../execution/io.js";
import { ByteSource } from "../execution/source.js";
import { invalid } from "../execution/history.js";
import type { Host } from "../session.js";
import { WithBytes, binding, inlineBytes } from "./backend.js";
import type { Bindings } from "./backend.js";
import type { Program } from "./vm.js";

export const ProcessOptions = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  stdin: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      ByteSource,
      Schema.Struct({ type: Schema.Literal("interactive") }),
    ]),
  ),
});
const Process = Schema.Struct({
  runtime: Schema.Literal("process"),
  executable: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  ...ProcessOptions.fields,
});
export type ProcessSpec = typeof Process.Type;

const QuickJS = Schema.Struct({
  runtime: Schema.Literal("quickjs"),
  code: Schema.String,
  input: Schema.optionalKey(Schema.Json),
});
const Spawn = Schema.Union([QuickJS, Process]);
export const Next = Schema.Struct({
  waitMs: Schema.optionalKey(Schema.Natural),
  maxBytes: Schema.optionalKey(Schema.Natural),
});
const Observe = Schema.Struct({
  ...Next.fields,
  offset: Schema.optionalKey(Schema.Natural),
});
const IdArgs = Schema.Tuple([Schema.Natural]);

export const nextUpdate = Effect.fnUntraced(function* (
  session: Pick<Host, "next" | "result">,
  id: number,
  options: NextOptions,
) {
  const update = yield* session.next(id, options);
  if (update.kind !== "process" || !update.resultAvailable) {
    return update;
  }
  const result = yield* session.result(id);
  if (result.status === "failed" && result.error.type === "json") {
    return { ...update, error: result.error.value };
  }
  if (result.status !== "succeeded") {
    return update;
  }
  const exit = result.value.value;
  if (exit && typeof exit === "object") {
    if ("exitCode" in exit) {
      return { ...update, exitCode: exit.exitCode };
    }
    if ("signal" in exit) {
      return { ...update, signal: exit.signal };
    }
  }
  return yield* invalid("Unexpected process result");
});

export function executionBindings(
  host: Host,
  start: (program: Program) => Effect.Effect<number, Error>,
  spawnProcess: (spec: ProcessSpec) => Effect.Effect<number, Error>,
): Bindings {
  return {
    "execution.spawn": binding(Schema.Tuple([Spawn]), ([spec]) =>
      spec.runtime === "process"
        ? spawnProcess(spec)
        : start({ code: spec.code, input: spec.input ?? null }),
    ),
    "execution.collect": binding(
      Schema.Tuple([ByteSource, Schema.Literals(["bytes", "text"])]),
      ([ref, format]) =>
        Effect.gen(function* () {
          const data = yield* collectBytes(yield* host.source(ref), inlineBytes, "Complete read");
          if (format === "bytes") {
            return new WithBytes({}, data);
          }
          return yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data),
            catch: () => new TypeError("Invalid UTF-8"),
          });
        }),
    ),
    ...managementBindings(host),
  };
}

export function managementBindings(host: Host): Bindings {
  return {
    "execution.outcome": binding(IdArgs, ([id]) =>
      Effect.map(host.result(id), (result) => {
        if (result.status === "cancelled") {
          return result;
        }
        const payload = result.status === "failed" ? result.error : result.value;
        const metadata = { status: result.status };
        if (payload.type === "execution") {
          return { ...metadata, executionId: payload.value };
        }
        return payload.type === "bytes"
          ? new WithBytes(metadata, payload.value)
          : { ...metadata, data: payload.value };
      }),
    ),
    "execution.next": binding(Schema.Tuple([Schema.Natural, Next]), ([id, options]) =>
      nextUpdate(host, id, options),
    ),
    "execution.observe": binding(Schema.Tuple([Schema.Natural, Observe]), ([id, options]) =>
      Effect.map(host.observe(id, options), ({ output, ...summary }) => {
        if (!output) {
          return summary;
        }
        const { data, ...range } = output;
        return new WithBytes({ ...summary, output: range }, data);
      }),
    ),
    "execution.cancel": binding(IdArgs, ([id]) => Effect.as(host.cancel(id), null)),
    "execution.release": binding(IdArgs, ([id]) => Effect.as(host.release(id), null)),
    list: binding(Schema.Tuple([]), () => host.list()),
  };
}
