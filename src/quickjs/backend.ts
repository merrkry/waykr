import { Worker } from "node:worker_threads";
import { Cause, Effect, Exit, Predicate, Queue, Schema } from "effect";
import { ImageSource } from "../execution/source.js";
import type { Output } from "../execution/consumer.js";
import { asInputError } from "../execution/history.js";
import { bytes, json } from "../execution/result.js";
import type { Prepare } from "../execution/supervisor.js";
import type { Message, WorkerInput } from "./protocol.js";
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

function launch(input: WorkerInput, inbox: Queue.Queue<Message>) {
  // Node rejects --input-type when loading a worker from a file.
  const inline = process.execArgv.some(
    (arg) => arg === "--input-type" || arg.startsWith("--input-type="),
  );
  const worker = new Worker(new URL("./worker.js", import.meta.url), {
    workerData: input,
    ...(inline && { execArgv: [] }),
  });
  const receive = (message: Message) => Queue.offerUnsafe(inbox, message);
  worker.on("message", receive);
  worker.once("error", (error) => receive({ type: "failure", message: String(error) }));
  const exited = new Promise<void>((resolve) => {
    worker.once("exit", (code) => {
      receive({ type: "failure", message: `QuickJS worker exited before completion (${code})` });
      resolve();
    });
  });
  return {
    reply: (reply: Reply) => {
      try {
        worker.postMessage(reply);
      } catch (error) {
        receive({ type: "failure", message: String(error) });
      }
    },
    async stop() {
      // Interrupt synchronous computation and wake a writer waiting for space.
      Atomics.store(input.slots, 0, -1);
      Atomics.notify(input.slots, 0);
      await worker.terminate();
      await exited;
    },
  };
}

export function quickjs(
  program: Program,
  bind: (id: number) => Bindings,
  notify: (id: number, message: string) => void,
): Prepare<QuickJSExecution> {
  return (open, id) => {
    const bindings = bind(id);
    const output = open();
    const run = Effect.gen(function* () {
      const wasm = yield* Effect.tryPromise(loadWasm);
      const inbox = yield* Queue.unbounded<Message>();
      const slots = new Int32Array(new SharedArrayBuffer(4));
      slots[0] = 16;
      const names = Object.keys(bindings);
      const worker = yield* Effect.acquireRelease(
        Effect.try(() => launch({ wasm, program, names, slots }, inbox)),
        (worker) => Effect.promise(() => worker.stop()),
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
            Atomics.add(slots, 0, 1);
            Atomics.notify(slots, 0);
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
            yield* Effect.forkScoped(Effect.map(invoke(bindings, message.request), worker.reply));
            break;
        }
      }
    });
    return { execution: { kind: "quickjs", output }, run };
  };
}
