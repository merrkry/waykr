import { Effect } from "effect";
import { makeSupervisor, type Limits } from "./execution/supervisor.js";
import type { ByteStream } from "./execution/io.js";
import { captureImage, type ImageExecution } from "./image.js";
import { makeProcessBackend, type Command, type ProcessExecution } from "./process/backend.js";
import { quickjs, type QuickJSExecution, type Bindings } from "./quickjs/backend.js";
import type { Program } from "./quickjs/vm.js";

export const makeSession = Effect.fn("makeSession")(function* (limits?: Limits) {
  const supervisor = yield* makeSupervisor<ProcessExecution | ImageExecution | QuickJSExecution>(
    limits,
  );
  const process = yield* makeProcessBackend();
  const spawn = Effect.fnUntraced(function* (command: Command, label: string = command.executable) {
    return yield* supervisor.start(label, yield* process(command));
  });
  const readImage = (source: ByteStream, label = "readImage") =>
    supervisor.start(label, () => ({ execution: { kind: "image" }, run: captureImage(source) }));

  const evaluate = (program: Program, bindings?: Bindings) =>
    supervisor.start(program.code, quickjs(program, bindings));
  return { ...supervisor, spawn, readImage, evaluate };
});

export type Session = Effect.Success<ReturnType<typeof makeSession>>;
