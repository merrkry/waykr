import { Effect } from "effect";
import { makeSupervisor, type Limits } from "./execution/supervisor.js";
import type { ByteStream } from "./execution/io.js";
import { captureImage, type ImageExecution } from "./image.js";
import { makeProcessBackend, type Command, type ProcessExecution } from "./process/backend.js";

export const makeSession = Effect.fn("makeSession")(function* (limits?: Limits) {
  const supervisor = yield* makeSupervisor<ProcessExecution | ImageExecution>(limits);
  const process = yield* makeProcessBackend();
  const spawn = Effect.fnUntraced(function* (command: Command, label: string = command.executable) {
    return yield* supervisor.start(label, yield* process(command));
  });
  const readImage = (source: ByteStream, label = "readImage") =>
    supervisor.start(label, () => ({ execution: { kind: "image" }, run: captureImage(source) }));

  return { ...supervisor, spawn, readImage };
});

export type Session = Effect.Success<ReturnType<typeof makeSession>>;
