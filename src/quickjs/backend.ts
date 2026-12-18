import { Cause, Effect, Exit, Predicate, Queue, Schema } from "effect";
import { ImageSource } from "../execution/source.js";
import type { Output } from "../execution/consumer.js";
import { asInputError } from "../execution/history.js";
import type { History } from "../execution/history.js";
import { bytes, json } from "../execution/result.js";
import type { Prepare } from "../execution/supervisor.js";
import { prepareProgram } from "./pool.js";
import type {
  ExecutionHandle,
  ExecutionMessage,
  PoolPriority,
  PreparedProgram,
  QuickJSPool,
} from "./pool.js";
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

const cancelExecution = (execution: ExecutionHandle) => Effect.promise(() => execution.cancel());

function makeOffer(inbox: Queue.Queue<ExecutionMessage>) {
  return (message: ExecutionMessage) => {
    Queue.offerUnsafe(inbox, message);
  };
}

// Keep acquisition separate from the long-lived message loop and top-level so
// neither the loop frame nor the release finalizer retains the prepared input.
function acquireExecution(
  pool: QuickJSPool,
  prepared: PreparedProgram,
  names: Array<string>,
  priority: PoolPriority,
) {
  let pending: PreparedProgram | undefined = prepared;
  return Effect.flatMap(Queue.unbounded<ExecutionMessage>(), (inbox) => {
    const offer = makeOffer(inbox);
    return Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => {
          const next = pending;
          pending = undefined;
          if (!next) {
            throw new Error("QuickJS program already submitted");
          }
          return pool.submit(next, names, offer, priority);
        }),
        cancelExecution,
      ),
      (handle) => ({ inbox, handle }),
    );
  });
}

const consumeMessages = Effect.fnUntraced(function* (
  inbox: Queue.Queue<ExecutionMessage>,
  handle: ExecutionHandle,
  bindings: Bindings,
  output: History,
  notify: (id: number, message: string) => void,
  id: number,
) {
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
        return Predicate.isUint8Array(message.value) ? bytes(message.value) : json(message.value);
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

function makeRun(
  pool: QuickJSPool,
  prepared: PreparedProgram,
  bindings: Bindings,
  output: History,
  notify: (id: number, message: string) => void,
  id: number,
  priority: PoolPriority,
) {
  return Effect.flatMap(
    acquireExecution(pool, prepared, Object.keys(bindings), priority),
    ({ inbox, handle }) => consumeMessages(inbox, handle, bindings, output, notify, id),
  );
}

export function quickjs(
  pool: QuickJSPool,
  program: Program,
  bind: (id: number) => Bindings,
  notify: (id: number, message: string) => void,
  priority: PoolPriority = "normal",
): Prepare<QuickJSExecution> {
  return (open, id) => {
    // Capture caller-owned program inputs once synchronously before async startup or queueing.
    let prepared: PreparedProgram | undefined;
    let snapshotError: Error | undefined;
    try {
      prepared = prepareProgram(program);
    } catch (error) {
      snapshotError = error instanceof Error ? error : new Error(String(error));
    }
    const bindings = bind(id);
    const output = open();
    const run =
      snapshotError || !prepared
        ? Effect.fail(snapshotError ?? new Error("Invalid QuickJS program"))
        : makeRun(pool, prepared, bindings, output, notify, id, priority);
    return { execution: { kind: "quickjs", output }, run };
  };
}
