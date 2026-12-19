import { Effect, Schema, Stream } from "effect";
import type { CapacityPressure } from "./execution/admission.js";
import type { ByteSource, OutputSource } from "./execution/source.js";
import { asInputError, invalid } from "./execution/history.js";
import { makeSupervisor, OutputExpired } from "./execution/supervisor.js";
import type { Limits } from "./execution/supervisor.js";
import { processTools } from "./quickjs/process.js";
import { makeLocalEnvironment } from "./environment.js";
import type { Environment } from "./environment.js";
import type { Registry } from "./mcp/registry.js";
import { mcpBinding } from "./quickjs/mcp.js";
import { apiBinding } from "./quickjs/api.js";
import { processBindings } from "./quickjs/bash.js";
import type { Command, ProcessExecution } from "./process/backend.js";
import { binding, quickjs } from "./quickjs/backend.js";
import type { QuickJSExecution, Bindings } from "./quickjs/backend.js";
import { makeQuickJSPool } from "./quickjs/pool.js";
import { executionBindings, managementBindings } from "./quickjs/executions.js";
import type { Program } from "./quickjs/vm.js";

export type RuntimeEvent = CapacityPressure | { type: "notification"; id: number; message: string };
type Publish = (event: RuntimeEvent) => void;

const makeHost = Effect.fnUntraced(function* (
  environment: Environment,
  limits: Limits,
  publish: Publish,
  generation: number,
) {
  const supervisor = yield* makeSupervisor<ProcessExecution | QuickJSExecution>(
    limits,
    publish,
    generation,
  );
  const spawn = Effect.fnUntraced(function* (
    command: Command,
    label: string = command.executable,
    parent?: number,
  ) {
    return yield* supervisor.start(
      label,
      yield* environment.prepareProcess(command),
      parent === undefined ? "normal" : { parent },
    );
  });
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
      return environment.readFile(ref.path);
    }
    if (ref.type === "result") {
      const result = yield* supervisor.result(ref.id);
      if (result.status !== "succeeded" || result.value.type !== "bytes") {
        return yield* invalid("Expected a byte result");
      }
      return Stream.make(result.value.value);
    }
    if (ref.type === "reply" || ref.type === "attachment") {
      // Check the reference before launch. A queued process may start after
      // eviction, so fetch even the first bytes only when stdin pulls them.
      yield* supervisor.readAttachment(ref, 0, 0);
      return Stream.unfold(0, (offset) =>
        Effect.gen(function* () {
          if (offset < 0) {
            return undefined;
          }
          const page = yield* supervisor
            .readAttachment(ref, offset, 65_536)
            .pipe(Effect.mapError(asInputError));
          return [page.data, page.eof ? -1 : page.next] as const;
        }),
      );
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

interface RuntimeOptions {
  mcp?: Registry | undefined;
  generation?: number;
  environment?: Environment | undefined;
  limits?: Limits | undefined;
  publish?: Publish;
}

export const makeRuntime = Effect.fn("makeRuntime")(function* ({
  environment,
  limits = {},
  mcp,
  generation = 0,
  publish = () => {},
}: RuntimeOptions = {}) {
  const target = environment ?? (yield* makeLocalEnvironment());
  // Register pool shutdown before supervisor so scope close stops executions first.
  const pool = yield* makeQuickJSPool();
  const host = yield* makeHost(target, limits, publish, generation);
  const notify = (id: number, message: string) => publish({ type: "notification", id, message });

  function evaluate(program: Program, extra?: Bindings) {
    const { memoryLimit } = program;
    function start(child: Program, parent?: number): Effect.Effect<number, Error> {
      const vm = memoryLimit === undefined ? child : { ...child, memoryLimit };
      const bind = (id: number) => {
        const tools = processTools(host, id);
        return {
          ...extra,
          apply_patch: binding(Schema.Tuple([Schema.String]), ([patch]) => target.patch(patch)),
          api: apiBinding(mcp),
          ...(mcp && { "mcp.call": mcpBinding(mcp, host, id) }),
          ...processBindings(tools),
          ...executionBindings(host, (spec) => start(spec, id), tools.spawn),
        };
      };
      return host.start(
        child.code,
        quickjs(pool, vm, bind, notify),
        parent === undefined ? "normal" : { parent },
      );
    }
    return start(program);
  }

  const manage = (code: string) =>
    host.start(
      code,
      quickjs(
        pool,
        { code },
        () => ({ ...managementBindings(host), api: apiBinding() }),
        notify,
        "management",
      ),
      "management",
    );
  return { ...host, shutdown: Effect.ensuring(host.shutdown, pool.shutdown), evaluate, manage };
});

export type Runtime = Effect.Success<ReturnType<typeof makeRuntime>>;
