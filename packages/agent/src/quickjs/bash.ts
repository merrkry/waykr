import { Effect, Schema } from "effect";
import { LiveOutput, ByteSource } from "../execution/source.js";
import { binding, WithBytes } from "./backend.js";
import type { Bindings } from "./backend.js";
import { InlineBytes, ReadOptions, BashOptions } from "./executions.js";
import type { processTools } from "./process.js";

export function processBindings(sh: ReturnType<typeof processTools>): Bindings {
  return {
    bash: binding(
      Schema.Tuple([Schema.String, Schema.optionalKey(BashOptions)]),
      ([command, options]) => sh.start(command, options),
    ),
    "execution.read": binding(
      Schema.Tuple([
        ByteSource,
        Schema.Union([
          Schema.Natural,
          Schema.Struct({ offset: Schema.Natural, stamp: Schema.String }),
        ]),
        ReadOptions,
      ]),
      ([ref, offset, options]) =>
        Effect.map(sh.readNext(ref, offset, options), (page) =>
          page ? new WithBytes({ next: page.next, eof: page.eof }, page.data) : null,
        ),
    ),
    write: binding(
      Schema.Tuple([
        Schema.Natural,
        Schema.Union([Schema.String, InlineBytes]),
        Schema.optionalKey(Schema.Boolean),
      ]),
      ([id, chunk, last]) => Effect.as(sh.write(id, chunk, last), null),
    ),
    close: binding(Schema.Tuple([Schema.Natural]), ([id]) => Effect.as(sh.close(id), null)),
    "execution.snapshot": binding(Schema.Tuple([LiveOutput]), ([ref]) => sh.snapshot(ref)),
  };
}
