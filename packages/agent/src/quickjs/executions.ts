import { Effect, Schema } from "effect";
import { collectBytes } from "../execution/io.js";
import { ByteSource } from "../execution/source.js";
import { invalid } from "../input.js";
import type { Host } from "../runtime.js";
import { ResultRead, WithBytes, binding, inlineBytes } from "./backend.js";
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
export const ReadOptions = Schema.Struct({
  waitMs: Schema.optionalKey(Schema.Natural),
  maxBytes: Schema.optionalKey(Schema.Natural),
});
const IdArgs = Schema.Tuple([Schema.Natural]);
const Cursor = Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)));

function cursor(id: number, attachment: number | null, offset: number) {
  return Buffer.from(id + ":" + (attachment ?? "") + ":" + offset).toString("base64url");
}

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
      Effect.map(
        host.storedResult(id),
        (stored) =>
          // Reserve room for the status and the data or executionId envelope.
          new ResultRead(stored.size + 64, () => {
            const result = stored.read();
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
    ),
    "execution.status": binding(IdArgs, ([id]) => host.status(id)),
    "execution.content": binding(
      Schema.Tuple([Schema.Natural, Schema.NullOr(Schema.Natural), Cursor, ReadOptions]),
      ([id, attachment, position, options]) =>
        Effect.gen(function* () {
          const offset =
            position === null
              ? 0
              : Number(Buffer.from(position, "base64url").toString().split(":")[2]);
          if (
            position !== null &&
            (!Number.isSafeInteger(offset) ||
              offset < 0 ||
              cursor(id, attachment, offset) !== position)
          ) {
            return yield* invalid("Invalid content cursor for this execution");
          }
          if (
            options.maxBytes !== undefined &&
            (options.maxBytes < 1 || options.maxBytes > inlineBytes)
          ) {
            return yield* invalid("Content reads require maxBytes between 1 and 1048576");
          }
          const { next, ...page } = yield* host.content(
            id,
            offset,
            options,
            attachment ?? undefined,
          );
          return { ...page, next: cursor(id, attachment, next) };
        }),
    ),
    "execution.cancel": binding(IdArgs, ([id]) => Effect.as(host.cancel(id), null)),
    "execution.release": binding(IdArgs, ([id]) => Effect.as(host.release(id), null)),
    list: binding(Schema.Tuple([]), () => host.list()),
  };
}
