import { Effect, Predicate, Schema } from "effect";
import { collectBytes, decodeText } from "../execution/io.js";
import type { Position } from "../execution/consumer.js";
import { ByteSource, PublicationRef } from "../execution/source.js";
import { invalid, Label } from "../input.js";
import { decodeInput } from "./process.js";
import type { Host } from "../runtime.js";
import { ResultRead, WithBytes, binding, inlineBytes } from "./backend.js";
import type { Bindings } from "./backend.js";
import type { Program } from "./vm.js";

export const InlineBytes = Schema.Struct({ type: Schema.Literal("inline"), base64: Schema.String });
const ProcessOptions = Schema.Struct({
  label: Schema.optionalKey(Label),
  cwd: Schema.optionalKey(Schema.String),
  stdin: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      ByteSource,
      InlineBytes,
      Schema.Struct({ type: Schema.Literal("interactive") }),
    ]),
  ),
});
export const BashOptions = Schema.Struct({
  ...ProcessOptions.fields,
  stderr: Schema.optionalKey(Schema.Literal("separate")),
});
const Process = Schema.Struct({
  runtime: Schema.Literal("process"),
  executable: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  ...ProcessOptions.fields,
});
export type ProcessSpec = typeof Process.Type;

const QuickJS = Schema.Struct({
  label: Schema.optionalKey(Label),
  runtime: Schema.Literal("quickjs"),
  code: Schema.String,
  input: Schema.optionalKey(Schema.Json),
});
const Spawn = Schema.Union([QuickJS, Process]);
export const ReadOptions = Schema.Struct({
  waitMs: Schema.optionalKey(Schema.Natural),
  maxBytes: Schema.optionalKey(Schema.Natural),
});
const PageArgs = Schema.Tuple([Schema.Natural, Schema.Natural]);
const IdArgs = Schema.Tuple([Schema.Natural]);
const Cursor = Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)));

function cursor(id: number, offset: Position) {
  return Buffer.from(id + ":" + JSON.stringify(offset)).toString("base64url");
}

const decodePosition = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([Schema.Natural, Schema.Tuple([Schema.Natural, Schema.Natural, Schema.Boolean])]),
  ),
);

export function executionBindings(
  host: Host,
  caller: number,
  start: (program: Program & { label?: string }) => Effect.Effect<number, Error>,
  spawnProcess: (spec: ProcessSpec) => Effect.Effect<number, Error>,
): Bindings {
  return {
    "execution.spawn": binding(Schema.Tuple([Spawn]), ([spec]) =>
      spec.runtime === "process" ? spawnProcess(spec) : start(spec),
    ),
    "execution.collect": binding(
      Schema.Tuple([ByteSource, Schema.Literals(["bytes", "text"])]),
      ([ref, format]) =>
        Effect.gen(function* () {
          const data = yield* collectBytes(
            yield* host.source(ref, caller),
            inlineBytes,
            "Complete read",
          );
          if (format === "bytes") {
            return new WithBytes({}, data);
          }
          return yield* decodeText(data, ref.type !== "snapshot" || ref.eof);
        }),
    ),
    "execution.publish": binding(
      Schema.Tuple([Schema.Union([Schema.String, InlineBytes]), Schema.optionalKey(Label)]),
      Effect.fnUntraced(function* ([body, label]) {
        const data = decodeInput(body);
        if (!Predicate.isUint8Array(data)) {
          return yield* data;
        }
        return yield* host.publish(
          caller,
          data,
          typeof body === "string" ? "json" : "bytes",
          label,
        );
      }),
    ),
    "execution.publication": binding(Schema.Tuple([Schema.Natural, Label]), ([id, label]) =>
      host.lookupPublication(id, label),
    ),
    "execution.publications": binding(PageArgs, ([id, after]) => host.publications(id, after)),
    "execution.value": binding(Schema.Tuple([PublicationRef]), ([ref]) =>
      Effect.map(
        host.publication(ref),
        ({ ref: { byteLength, format }, read }) =>
          new ResultRead(byteLength + 64, () => {
            const data = read(0, byteLength).data;
            host.trace?.({
              type: "read",
              source: "publication",
              id: ref.id,
              caller,
              bytes: data.length,
            });
            return new WithBytes({ format }, data);
          }),
      ),
    ),
    "execution.outcome": binding(IdArgs, ([id]) =>
      Effect.map(
        Effect.all([host.status(id), host.storedResult(id, caller)]),
        ([{ kind, streams }, stored]) =>
          // Reserve room for the status and the data or executionId envelope.
          new ResultRead(stored.size + 64, () => {
            const result = stored.read();
            host.trace?.({ type: "read", source: "result", id, caller, bytes: stored.size });
            if (result.status === "cancelled") {
              return result;
            }
            const payload = result.status === "failed" ? result.error : result.value;
            const metadata = {
              status: result.status,
              ...(result.status === "succeeded" && kind === "mcp" && { kind }),
              ...(result.status === "succeeded" && streams && { streams }),
            };
            if (payload.type === "execution") {
              return { ...metadata, executionId: payload.value };
            }
            if (payload.type === "structured") {
              const { value, tags, images, data } = payload;
              return new WithBytes({ ...metadata, structured: { value, tags, images } }, data);
            }
            return payload.type === "bytes"
              ? new WithBytes(metadata, payload.value)
              : { ...metadata, data: payload.value };
          }),
      ),
    ),
    "execution.lookup": binding(Schema.Tuple([Label]), ([label]) => host.lookupLabel(label)),
    "execution.status": binding(IdArgs, ([id]) => host.status(id)),
    "execution.content": binding(
      Schema.Tuple([Schema.Natural, Cursor, ReadOptions]),
      ([id, position, options]) =>
        Effect.gen(function* () {
          let offset: Position = 0;
          if (position !== null) {
            const decoded = decodePosition(
              Buffer.from(position, "base64url").toString().split(":")[1],
            );
            if (decoded._tag === "None" || cursor(id, decoded.value) !== position) {
              return yield* invalid("Invalid content cursor for this execution");
            }
            offset = decoded.value;
          }
          if (
            options.maxBytes !== undefined &&
            (options.maxBytes < 1 || options.maxBytes > inlineBytes)
          ) {
            return yield* invalid("Content reads require maxBytes between 1 and 1048576");
          }
          const { next, ...page } = yield* host.content(id, offset, options);
          return { ...page, next: cursor(id, next) };
        }),
    ),
    "execution.children": binding(IdArgs, ([id]) => host.children(id)),
    "execution.cancel": binding(
      Schema.Tuple([
        Schema.Natural,
        Schema.optionalKey(Schema.Struct({ recursive: Schema.optionalKey(Schema.Boolean) })),
      ]),
      ([id, options]) => Effect.as(host.cancel(id, options), null),
    ),
    "execution.release": binding(IdArgs, ([id]) => Effect.as(host.release(id), null)),
    list: binding(Schema.Tuple([]), () => host.list()),
  };
}
