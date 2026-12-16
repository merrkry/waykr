import { Effect, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { ByteSource, OutputSource } from "../execution/source.js";
import { binding, WithBytes, type Bindings } from "./backend.js";
import { Next } from "./executions.js";
import type { processTools } from "./process.js";

const Bash = Schema.Struct({
  yieldMs: Schema.optionalKey(Schema.Natural),
  cwd: Schema.optionalKey(Schema.String),
  stdin: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      ByteSource,
      Schema.Struct({ type: Schema.Literal("interactive") }),
    ]),
  ),
});
const Read = Schema.Struct({
  offset: Schema.optionalKey(Schema.Natural),
  limit: Schema.optionalKey(Schema.Natural),
  encoding: Schema.optionalKey(Schema.Literals(["utf8", "base64"])),
});

export function processBindings(sh: ReturnType<typeof processTools>): Bindings {
  return {
    bash: binding(Schema.Tuple([Schema.String, Schema.optionalKey(Bash)]), ([command, options]) =>
      Effect.flatMap(sh.start(command, options), (id) => sh.initial(id, options?.yieldMs)),
    ),
    "execution.read": binding(
      Schema.Tuple([OutputSource, Schema.Natural, Next]),
      ([ref, offset, options]) =>
        Effect.map(
          sh.readNext(ref, offset, options),
          ({ data, next, eof }) =>
            new WithBytes({ next, status: data.length ? "data" : eof ? "eof" : "pending" }, data),
        ),
    ),
    write: binding(Schema.Tuple([Schema.Natural, Schema.String]), ([id, text]) =>
      Effect.as(sh.write(id, text), null),
    ),
    close: binding(Schema.Tuple([Schema.Natural]), ([id]) => Effect.as(sh.close(id), null)),
    snapshot: binding(Schema.Tuple([OutputSource]), ([ref]) => sh.snapshot(ref)),
    read: binding(Schema.Tuple([OutputSource, Schema.optionalKey(Read)]), ([ref, options]) =>
      Effect.gen(function* () {
        const offset = options?.offset ?? 0;
        const { data, next, eof } = yield* sh.read(ref, offset, options?.limit);
        if (options?.encoding === "base64") return { data: Base64.encode(data), next, eof };
        // Leave incomplete UTF-8 bytes for the next page, including a split
        // character at the end of a still-growing output.
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, {
          stream: !eof,
        });
        const consumed = new TextEncoder().encode(text).length;
        if (data.length && !consumed && data.length === options?.limit) {
          throw new RangeError("Increase limit to fit a UTF-8 character");
        }
        return { text, next: offset + consumed, eof };
      }),
    ),
  };
}
