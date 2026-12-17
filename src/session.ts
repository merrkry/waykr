import { Effect, FileSystem, Stream } from "effect";
import type { CapacityPressure } from "./execution/admission.js";
import type { ByteSource, OutputSource } from "./execution/source.js";
import { invalid } from "./execution/history.js";
import { makeSupervisor, OutputExpired } from "./execution/supervisor.js";
import type { Limits } from "./execution/supervisor.js";
import { processTools } from "./quickjs/process.js";
import { makePatchBinding } from "./quickjs/patch.js";
import { apiBinding } from "./quickjs/api.js";
import type { RecordQuery } from "./quickjs/api.js";
import { processBindings } from "./quickjs/bash.js";
import { makeProcessBackend } from "./process/backend.js";
import type { Command, ProcessExecution } from "./process/backend.js";
import { quickjs } from "./quickjs/backend.js";
import type { QuickJSExecution, Bindings } from "./quickjs/backend.js";
import { executionBindings, managementBindings } from "./quickjs/executions.js";
import type { Program } from "./quickjs/vm.js";

export type SessionEvent = CapacityPressure | { type: "notification"; id: number; message: string };
type Publish = (event: SessionEvent) => void;

const makeHost = Effect.fnUntraced(function* (limits: Limits, publish: Publish) {
  const supervisor = yield* makeSupervisor<ProcessExecution | QuickJSExecution>(limits, publish);
  const process = yield* makeProcessBackend();
  const spawn = Effect.fnUntraced(function* (
    command: Command,
    label: string = command.executable,
    parent?: number,
  ) {
    return yield* supervisor.start(
      label,
      yield* process(command),
      parent === undefined ? "normal" : { parent },
    );
  });
  const fs = yield* FileSystem.FileSystem;
  const output = Effect.fnUntraced(function* (ref: OutputSource) {
    const execution = yield* supervisor.execution(ref.id);
    if (execution.kind !== "process") {
      return yield* invalid(
        `QuickJS execution ${ref.id} has no ${ref.stream}. Use execution(${ref.id}).result() for its return value or return execution(${ref.id}) to see output and status.`,
      );
    }
    const log = execution[ref.stream];
    const { bytes, start } = log.info();
    const until = ref.until ?? bytes;
    if (!Number.isSafeInteger(until) || until < 0 || until > bytes) {
      return yield* invalid("Invalid snapshot");
    }
    return { log, until, start };
  });

  const source = Effect.fnUntraced(function* (ref: ByteSource) {
    if (ref.type === "file") {
      return fs.stream(ref.path);
    }
    if (ref.type === "result") {
      const result = yield* supervisor.result(ref.id);
      if (result.status !== "succeeded" || result.value.type !== "bytes") {
        return yield* invalid("Expected a byte result");
      }
      return Stream.make(result.value.value);
    }
    const { log, start, until } = yield* output(ref);
    if (start > 0 && until > 0) {
      return yield* new OutputExpired({ id: ref.id, offset: 0, start });
    }
    return log.stream(ref.until);
  });

  return { ...supervisor, spawn, output, source };
});

export type Host = Effect.Success<ReturnType<typeof makeHost>>;

export const makeSession = Effect.fn("makeSession")(function* (
  limits: Limits = {},
  publish: Publish = () => {},
  recordQuery?: RecordQuery,
) {
  const host = yield* makeHost(limits, publish);
  const patch = yield* makePatchBinding();

  const notify = (id: number, message: string) => publish({ type: "notification", id, message });

  function evaluate(program: Program, extra?: Bindings) {
    const { memoryLimit } = program;
    function start(child: Program, parent?: number): Effect.Effect<number, Error> {
      const vm = memoryLimit === undefined ? child : { ...child, memoryLimit };
      const bind = (id: number) => {
        const tools = processTools(host, id);
        return {
          ...extra,
          apply_patch: patch,
          api: apiBinding(id, recordQuery),
          ...processBindings(tools),
          ...executionBindings(host, (spec) => start(spec, id), tools.spawn),
        };
      };
      return host.start(
        child.code,
        quickjs(vm, bind, notify),
        parent === undefined ? "normal" : { parent },
      );
    }
    return start(program);
  }

  const manage = (code: string) =>
    host.start(
      code,
      quickjs(
        { code },
        (id) => ({ ...managementBindings(host), api: apiBinding(id, recordQuery) }),
        notify,
      ),
      "management",
    );
  return { ...host, evaluate, manage };
});

export type Session = Effect.Success<ReturnType<typeof makeSession>>;
