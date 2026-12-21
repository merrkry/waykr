import { Effect, Schema } from "effect";
import { LiveOutput, ReadableSource } from "../execution/source.js";
import { binding, WithBytes } from "./backend.js";
import type { Bindings } from "./backend.js";
import { ReadOptions, ProcessOptions } from "./executions.js";
import type { processTools } from "./process.js";

export function processBindings(sh: ReturnType<typeof processTools>): Bindings {
  return {
    bash: binding(
      Schema.Tuple([Schema.String, Schema.optionalKey(ProcessOptions)]),
      ([command, options]) => sh.start(command, options),
    ),
    "execution.read": binding(
      Schema.Tuple([
        ReadableSource,
        Schema.Natural,
        ReadOptions,
        Schema.Literals(["bytes", "text"]),
      ]),
      ([ref, offset, options, format]) =>
        Effect.map(sh.readNext(ref, offset, options, format), ({ data, next, eof }) =>
          data.length
            ? typeof data === "string"
              ? { next, status: "data", data }
              : new WithBytes({ next, status: "data" }, data)
            : { next, status: eof ? "eof" : "pending" },
        ),
    ),
    write: binding(Schema.Tuple([Schema.Natural, Schema.String]), ([id, text]) =>
      Effect.as(sh.write(id, text), null),
    ),
    close: binding(Schema.Tuple([Schema.Natural]), ([id]) => Effect.as(sh.close(id), null)),
    "execution.snapshot": binding(Schema.Tuple([LiveOutput]), ([ref]) => sh.snapshot(ref)),
  };
}
