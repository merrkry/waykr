import { Worker } from "node:worker_threads";
import { Cause, Effect, Exit, Queue, type Schema } from "effect";
import type { ByteReader } from "../execution/io.js";
import { json } from "../execution/result.js";
import type { Prepare } from "../execution/supervisor.js";
import type { Message, WorkerInput } from "./protocol.js";
import { loadWasm, type Call, type Program, type Reply } from "./vm.js";

export interface QuickJSExecution {
  readonly kind: "quickjs";
  readonly output: ByteReader;
}

export type Bindings = Readonly<
  Record<string, (args: Schema.Json[]) => Effect.Effect<Schema.Json, Error>>
>;

const invoke = Effect.fnUntraced(function* (
  bindings: Bindings,
  { id, name, args }: Call,
): Effect.fn.Return<Reply> {
  const binding = bindings[name];
  if (!binding || !Object.hasOwn(bindings, name)) return { id, error: "Unknown host function" };
  const exit = yield* Effect.exit(Effect.suspend(() => binding(args)));
  if (Exit.isSuccess(exit)) return { id, value: exit.value };
  const error = Cause.squash(exit.cause);
  return {
    id,
    error: error instanceof Error ? error.message || error.name : Cause.pretty(exit.cause),
  };
});

function launch(input: WorkerInput, inbox: Queue.Queue<Message>) {
  const worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: input });
  const receive = (message: Message) => Queue.offerUnsafe(inbox, message);
  worker.on("message", receive);
  worker.once("error", (error) => receive({ type: "failure", message: String(error) }));
  const exited = new Promise<void>((resolve) =>
    worker.once("exit", (code) => {
      receive({ type: "failure", message: `QuickJS worker exited before completion (${code})` });
      resolve();
    }),
  );
  return {
    reply(reply: Reply) {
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

export function quickjs(program: Program, bindings: Bindings = {}): Prepare<QuickJSExecution> {
  return (open) => {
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
          case "output":
            output.append(message.data);
            Atomics.add(slots, 0, 1);
            Atomics.notify(slots, 0);
            break;
          case "complete":
            return json(message.value);
          case "failure": {
            const error = new Error(message.message);
            if (message.name) error.name = message.name;
            return yield* Effect.fail(error);
          }
          case "call":
            // Calls live only as long as this VM. Executions they submit belong to the session.
            yield* Effect.forkScoped(Effect.map(invoke(bindings, message.request), worker.reply));
            break;
        }
      }
    });
    return { execution: { kind: "quickjs", output }, run };
  };
}
