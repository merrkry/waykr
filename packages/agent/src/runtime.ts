import { Effect, Schema, Stream } from "effect";
import type { CapacityPressure } from "./execution/admission.js";
import type { ByteSource, OutputSource } from "./execution/source.js";
import { asInputError, invalid } from "./input.js";
import { makeSupervisor, OutputExpired } from "./execution/supervisor.js";
import type { Limits } from "./execution/supervisor.js";
import { processTools } from "./quickjs/process.js";
import type { Environment } from "./environment.js";
import type { Registry } from "./mcp/registry.js";
import { catalogBindings, mcpBinding } from "./quickjs/mcp.js";
import { withApi } from "./quickjs/api.js";
import { processBindings } from "./quickjs/bash.js";
import type { Command, ProcessExecution } from "./process/backend.js";
import { binding, quickjs } from "./quickjs/backend.js";
import type { QuickJSExecution, Bindings } from "./quickjs/backend.js";
import { makeQuickJSPool } from "./quickjs/pool.js";
import { executionBindings } from "./quickjs/executions.js";
import { makeResources } from "./resources.js";
import type { Resources } from "./resources.js";
import type { Program } from "./quickjs/vm.js";

export type RuntimeEvent = CapacityPressure | { type: "notification"; id: number; message: string };
type Publish = (event: RuntimeEvent) => void;

const makeHost = Effect.fnUntraced(function* (
  environment: Environment,
  limits: Limits,
  publish: Publish,
  generation: number,
  resources: Resources,
) {
  const supervisor = yield* makeSupervisor<ProcessExecution | QuickJSExecution>(
    limits,
    publish,
    generation,
    resources,
  );
  const spawn = Effect.fnUntraced(function* (
    command: Command,
    {
      preview = command.executable,
      parent,
      label,
    }: {
      preview?: string;
      parent?: number | undefined;
      label?: string | undefined;
    } = {},
  ) {
    return yield* supervisor.start(
      preview,
      yield* environment.prepareProcess(command),
      parent === undefined ? "normal" : { parent },
      label === undefined ? {} : { label },
    );
  });
  const output = Effect.fnUntraced(function* (ref: OutputSource) {
    const execution = yield* supervisor.execution(ref.id);
    if (execution.kind !== "process") {
      return yield* invalid(
        `QuickJS execution ${ref.id} has no ${ref.stream}. Use execution(${ref.id}).result() for its return value or return execution(${ref.id}) to see output and status.`,
      );
    }
    const primary = execution.output;
    if (primary.stderr ? ref.stream === "output" : ref.stream !== "output") {
      return yield* invalid(
        primary.stderr
          ? "Use stdout or stderr for this process"
          : "Use output for merged Bash output",
      );
    }
    const log = ref.stream === "stderr" && primary.stderr ? primary.stderr : primary;
    const { bytes, start, eof } = log.info();
    const until = ref.type === "snapshot" ? ref.until : bytes;
    if (!Number.isSafeInteger(until) || until < 0 || until > bytes) {
      return yield* invalid("Invalid snapshot");
    }
    return { log, until, start, eof };
  });

  const resultSource = Effect.fnUntraced(function* (id: number, caller?: number) {
    const source = yield* supervisor.execution(id);
    if (source.kind === "process") {
      const stream = source.output.stderr ? "stdout or stderr" : "output";
      return yield* invalid(`Process ${id} returns an exit status. Read its ${stream} for bytes.`);
    }
    const result = yield* supervisor.storedResult(id, caller);
    if (result.status !== "succeeded" || !result.binary) {
      return yield* invalid("Expected a byte result");
    }
    return result.binary;
  });

  const source = Effect.fnUntraced(function* (ref: ByteSource, caller?: number) {
    if (ref.type === "file") {
      return environment.readFile(ref.path);
    }
    if (ref.type === "result") {
      const result = yield* resultSource(ref.id, caller);
      return Stream.unfold(0, (offset) =>
        Effect.sync(() => {
          if (offset >= result.size) {
            return undefined;
          }
          const data = result.read(offset, 65_536);
          return [data, offset + data.length] as const;
        }),
      );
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
    return log.stream(ref.type === "snapshot" ? ref.until : undefined);
  });

  return { ...supervisor, spawn, output, source, resultSource, pageFile: environment.pageFile };
});

export type Host = Effect.Success<ReturnType<typeof makeHost>>;

export interface RuntimeOptions {
  mcp?: Registry | undefined;
  generation?: number;
  environment: Environment;
  limits?: Limits | undefined;
  publish?: Publish;
  resources?: Resources | undefined;
}

export const makeRuntime = Effect.fn("makeRuntime")(function* ({
  environment,
  limits = {},
  mcp,
  generation = 0,
  resources = makeResources(),
  publish = () => {},
}: RuntimeOptions) {
  // Register pool shutdown before supervisor so scope close stops executions first.
  const pool = yield* makeQuickJSPool({}, resources);
  const host = yield* makeHost(environment, limits, publish, generation, resources);
  const catalog = mcp && catalogBindings(mcp);
  const notify = (id: number, message: string) => publish({ type: "notification", id, message });

  function evaluate(
    { useReservedSlot, ...program }: Program & { label?: string; useReservedSlot?: boolean },
    extra?: Bindings,
    toolCallId?: string,
  ) {
    const { memoryLimit } = program;
    function start(
      { label, ...child }: Program & { label?: string },
      parent?: number,
    ): Effect.Effect<number, Error> {
      const vm = memoryLimit === undefined ? child : { ...child, memoryLimit };
      const bind = (id: number) => {
        const tools = processTools(host, id);
        return withApi({
          ...extra,
          ...catalog,
          apply_patch: binding(Schema.Tuple([Schema.String]), ([patch]) =>
            environment.patch(patch),
          ),
          ...(mcp && { "mcp.call": mcpBinding(mcp, host, id) }),
          ...processBindings(tools),
          ...executionBindings(host, id, (spec) => start(spec, id), tools.spawn),
        });
      };
      // Only the top-level script can take the reserved slot. Its children
      // queue for normal capacity and run independently once admitted.
      const slot = parent === undefined && useReservedSlot ? "reserved" : "normal";
      return host.start(
        child.code,
        quickjs(pool, vm, bind, notify, slot),
        parent === undefined ? slot : { parent },
        {
          ...(label !== undefined && { label }),
          toolCallId: parent === undefined ? toolCallId : undefined,
        },
      );
    }
    return start(program);
  }

  return { ...host, shutdown: Effect.ensuring(host.shutdown, pool.shutdown), evaluate };
});

export type Runtime = Effect.Success<ReturnType<typeof makeRuntime>>;
