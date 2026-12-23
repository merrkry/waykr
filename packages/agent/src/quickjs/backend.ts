import { Cause, Effect, Exit, Predicate, Queue, Schema } from "effect";
import { ImageSource } from "../execution/source.js";
import type { Output } from "../execution/consumer.js";
import { asInputError } from "../input.js";
import type { History } from "../execution/history.js";
import { bytes, json, structured } from "../execution/result.js";
import type { Prepare } from "../execution/supervisor.js";
import type { ExecutionHandle, ExecutionMessage, QuickJSPool } from "./pool.js";
import type { PoolPriority } from "./scheduler.js";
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

// Retained results and publications can be looked up again after backpressure.
// Other bindings may have side effects or return mutable buffers.
export class ResultRead {
  constructor(
    readonly bytes: number,
    readonly read: () => Schema.Json | WithBytes,
  ) {}
}

type Response = Schema.Json | WithBytes | ResultRead;
export type Bindings = Readonly<
  Record<string, (args: Array<Schema.Json>) => Effect.Effect<Response, Error>>
>;

export function binding<A>(
  schema: Schema.Decoder<A>,
  handler: (args: A) => Effect.Effect<Response, Error>,
) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (args: Array<Schema.Json>) => Effect.flatMap(decode(args), handler);
}

function replyFor(id: number, value: Schema.Json | WithBytes): Reply {
  // oxlint-disable-next-line @nkzw/no-instanceof -- Plain JSON objects can have the same fields.
  return value instanceof WithBytes
    ? { id, value: value.metadata, bytes: value.data }
    : { id, value };
}

const invoke = Effect.fnUntraced(function* (
  bindings: Bindings,
  { id, name, args }: Call,
): Effect.fn.Return<Reply | ResultRead> {
  const binding = bindings[name];
  if (!binding || !Object.hasOwn(bindings, name)) {
    return { id, error: "Unknown host function" };
  }
  const exit = yield* Effect.exit(Effect.suspend(() => binding(args)));
  if (Exit.isSuccess(exit)) {
    const value = exit.value;
    // oxlint-disable-next-line @nkzw/no-instanceof -- A guest value cannot supply the private read operation.
    return value instanceof ResultRead ? value : replyFor(id, value);
  }
  const error = Cause.squash(exit.cause);
  if (!(error instanceof Error)) {
    return { id, error: Cause.pretty(exit.cause) };
  }
  const details: Record<string, number> = {};
  for (const key of ["id", "offset", "start", "limit", "attachment", "publication"] as const) {
    const value: unknown = Object.getOwnPropertyDescriptor(error, key)?.value;
    if (typeof value === "number") {
      details[key] = value;
    }
  }
  return { id, name: error.name, error: error.message || error.name, details };
});

function respond(bindings: Bindings, request: Call, handle: ExecutionHandle): Effect.Effect<void> {
  return Effect.flatMap(invoke(bindings, request), (reply) => {
    // oxlint-disable-next-line @nkzw/no-instanceof -- Only the internal result binding supports deferred reads.
    if (reply instanceof ResultRead) {
      const wait = handle.tryResult(reply.bytes, () => replyFor(request.id, reply.read()));
      if (wait) {
        // Retry by id. Do not retain the stored payload across a wait or bypass eviction.
        return Effect.andThen(wait, () => respond(bindings, request, handle));
      }
    } else {
      handle.reply(reply);
    }
    return Effect.void;
  });
}

const cancelExecution = (execution: ExecutionHandle) => Effect.promise(() => execution.cancel());

function makeOffer(inbox: Queue.Queue<ExecutionMessage>) {
  return (message: ExecutionMessage) => {
    Queue.offerUnsafe(inbox, message);
  };
}

// Keep the long-lived fiber outside the preparation closure, which owns the caller's input.
const runProgram = Effect.fnUntraced(function* (
  submit: ReturnType<QuickJSPool["prepare"]>,
  bindings: Bindings,
  output: History,
  notify: (id: number, message: string) => void,
  id: number,
) {
  const inbox = yield* Queue.unbounded<ExecutionMessage>();
  const handle = yield* Effect.acquireRelease(
    Effect.sync(() => submit(makeOffer(inbox))),
    cancelExecution,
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
      case "structured":
        return yield* Effect.try({
          try: () => structured(message.metadata, message.data),
          catch: asInputError,
        });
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
        yield* Effect.forkScoped(respond(bindings, message.request, handle));
        break;
    }
  }
});

export function quickjs(
  pool: QuickJSPool,
  program: Program,
  bind: (id: number) => Bindings,
  notify: (id: number, message: string) => void,
  priority: PoolPriority = "normal",
): Prepare<QuickJSExecution> {
  return (open, id) => {
    const bindings = bind(id);
    const output = open();
    const execution = { kind: "quickjs" as const, output };
    try {
      const submit = pool.prepare(program, Object.keys(bindings), priority);
      const run = runProgram(submit, bindings, output, notify, id);
      return { execution, run };
    } catch (error) {
      return {
        execution,
        run: Effect.fail(error instanceof Error ? error : new Error(String(error))),
      };
    }
  };
}
