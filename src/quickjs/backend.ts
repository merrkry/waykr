import { Cause, Effect, Exit, Predicate, Queue, Schema } from "effect";
import { ImageSource } from "../execution/source.js";
import type { Output } from "../execution/consumer.js";
import { asInputError } from "../execution/history.js";
import { bytes, json } from "../execution/result.js";
import type { Prepare } from "../execution/supervisor.js";
import { cloneProgram } from "./pool.js";
import type { ExecutionMessage, PoolPriority, QuickJSPool } from "./pool.js";
import { loadWasm } from "./vm.js";
import type { Call, Program, Reply } from "./vm.js";

export const inlineBytes = 1024 * 1024;

export interface QuickJSExecution {
  readonly kind: "quickjs";
  readonly output: Output;
}

// Keep binary data out of JSON. The guest receives it in the data field.
export class WithBytes {
  constructor(
    readonly metadata: Schema.JsonObject,
    readonly data: Uint8Array,
  ) {}
}

export type Bindings = Readonly<
  Record<string, (args: Array<Schema.Json>) => Effect.Effect<Schema.Json | WithBytes, Error>>
>;

export function binding<A>(
  schema: Schema.Decoder<A>,
  handler: (args: A) => Effect.Effect<Schema.Json | WithBytes, Error>,
) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (args: Array<Schema.Json>) => Effect.flatMap(decode(args), handler);
}

const invoke = Effect.fnUntraced(function* (
  bindings: Bindings,
  { id, name, args }: Call,
): Effect.fn.Return<Reply> {
  const binding = bindings[name];
  if (!binding || !Object.hasOwn(bindings, name)) {
    return { id, error: "Unknown host function" };
  }
  const exit = yield* Effect.exit(Effect.suspend(() => binding(args)));
  if (Exit.isSuccess(exit)) {
    const value = exit.value;
    // oxlint-disable-next-line @nkzw/no-instanceof -- Plain JSON objects can have the same fields.
    return value instanceof WithBytes
      ? { id, value: value.metadata, bytes: value.data }
      : { id, value };
  }
  const error = Cause.squash(exit.cause);
  if (!(error instanceof Error)) {
    return { id, error: Cause.pretty(exit.cause) };
  }
  const details: Record<string, number> = {};
  for (const key of ["id", "offset", "start", "limit"] as const) {
    const value: unknown = Object.getOwnPropertyDescriptor(error, key)?.value;
    if (typeof value === "number") {
      details[key] = value;
    }
  }
  return { id, name: error.name, error: error.message || error.name, details };
});

export function quickjs(
  pool: QuickJSPool,
  program: Program,
  bind: (id: number) => Bindings,
  notify: (id: number, message: string) => void,
  priority: PoolPriority = "normal",
): Prepare<QuickJSExecution> {
  return (open, id) => {
    // Capture caller-owned program inputs synchronously before async startup or queueing.
    let snapshot: Program | undefined;
    let snapshotError: Error | undefined;
    try {
      snapshot = cloneProgram(program);
    } catch (error) {
      snapshotError = error instanceof Error ? error : new Error(String(error));
    }
    const bindings = bind(id);
    const output = open();
    const run = Effect.gen(function* () {
      if (snapshotError || !snapshot) {
        return yield* Effect.fail(snapshotError ?? new Error("Invalid QuickJS program"));
      }
      const captured = snapshot;
      const wasm = yield* Effect.tryPromise(loadWasm);
      const inbox = yield* Queue.unbounded<ExecutionMessage>();
      const names = Object.keys(bindings);
      const handle = yield* Effect.acquireRelease(
        Effect.sync(() =>
          pool.submit(
            wasm,
            captured,
            names,
            (message) => {
              Queue.offerUnsafe(inbox, message);
            },
            priority,
          ),
        ),
        (execution) => Effect.promise(() => execution.cancel()),
      );

      for (;;) {
        const message = yield* Queue.take(inbox);
        switch (message.type) {
          case "notify":
          case "image":
          case "output":
            if (message.type === "notify") {
              notify(id, message.message);
            } else if (message.type === "image") {
              const source = yield* Schema.decodeUnknownEffect(ImageSource)(message.source);
              yield* Effect.try({
                try: () => output.appendRecord({ type: "image", source }),
                catch: asInputError,
              });
            } else {
              output.append(message.data);
            }
            handle.ack(message.turnId);
            break;
          case "suspended":
            handle.onSuspended();
            break;
          case "reference":
            return { type: "execution" as const, value: message.id };
          case "complete":
            return Predicate.isUint8Array(message.value)
              ? bytes(message.value)
              : json(message.value);
          case "failure": {
            const error = new Error(message.message);
            if (message.name) {
              error.name = message.name;
            }
            return yield* Effect.fail(error);
          }
          case "call":
            // Calls live only as long as this VM. Executions they submit belong to the supervisor.
            yield* Effect.forkScoped(Effect.map(invoke(bindings, message.request), handle.reply));
            break;
        }
      }
    });
    return { execution: { kind: "quickjs", output }, run };
  };
}
