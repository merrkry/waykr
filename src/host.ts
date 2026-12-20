import type { Models } from "@earendil-works/pi-ai";
import { Context, Effect, Exit, FileSystem, Layer, ManagedRuntime, Path, Scope } from "effect";
import { makeLocalAgent } from "./agent.js";
import type { Discovery } from "./context.js";
import type { AgentConfig } from "./harness/agent.js";
import { invalid } from "./input.js";
import { platform } from "./platform.js";
import { openSessionStore } from "./session/store.js";

export interface HostOptions {
  /** Omit for a temporary store removed when the host closes. */
  dataDir?: string;
}

export interface SessionOptions extends Omit<AgentConfig, "models" | "model"> {
  model: { provider: string; id: string };
  /** Base for local file and process operations. The caller supplies any sandbox. */
  cwd?: string;
  discovery?: Discovery;
}

const makeHost = Effect.fn("makeHost")(function* ({ dataDir }: HostOptions) {
  let database: string | undefined;
  if (dataDir !== undefined) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!dataDir) {
      return yield* invalid("Expected a data directory");
    }
    const dir = path.resolve(dataDir);
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    database = path.join(dir, "history.db");
  }
  const store = yield* openSessionStore(database);
  const scope = yield* Effect.scope;
  const active = new Set<string>();
  // Reserve before reading history so simultaneous resumes cannot open stale snapshots.
  const reserve = (id: string) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        if (active.has(id)) {
          return invalid("Session already active");
        }
        active.add(id);
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          active.delete(id);
        }),
    );
  const acquire = Effect.fn("acquireSession")(function* (id?: string) {
    if (id !== undefined) {
      yield* reserve(id);
      return yield* store.open(id);
    }
    const session = yield* store.open();
    yield* reserve(session.id);
    return session;
  });
  return { store, scope, acquire };
});

const HostService = Context.Service<Effect.Success<ReturnType<typeof makeHost>>>("waykr/Host");

export async function openLocalHost(
  options: HostOptions,
  models: Pick<Models, "getModel" | "streamSimple">,
) {
  const runtime = ManagedRuntime.make(
    Layer.effect(HostService, makeHost(options)).pipe(Layer.provideMerge(platform)),
  );
  const { store, scope, acquire } = await runtime
    .runPromise(HostService)
    .catch(async (error: unknown) => {
      await runtime.dispose();
      throw error;
    });
  let closing: Promise<void> | undefined;
  const closeHost = () => (closing ??= runtime.dispose());

  function open(settings: SessionOptions, id?: string) {
    return runtime.runPromise(
      Effect.gen(function* () {
        const model = models.getModel(settings.model.provider, settings.model.id);
        if (!model) {
          return yield* invalid("Unknown model");
        }
        const child = yield* Scope.fork(scope);
        const build = Effect.gen(function* () {
          const session = yield* acquire(id);
          return yield* makeLocalAgent({ ...settings, model, models, store, session });
        });
        const { sessionId, run, steer, abort, cacheStats } = yield* build.pipe(
          Scope.provide(child),
          Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
        );
        let disposed: Promise<void> | undefined;
        const close = () =>
          (disposed ??= closing ?? runtime.runPromise(Scope.close(child, Exit.void)));
        return {
          sessionId,
          run,
          steer,
          abort,
          cacheStats,
          getRun: (runId: string) => runtime.runPromise(store.runs.get(runId)),
          getRequests: (runId: string, after?: number, limit?: number) =>
            runtime.runPromise(store.runs.requests(runId, after, limit)),
          close,
          [Symbol.asyncDispose]: close,
        };
      }),
    );
  }
  return {
    createSession: (settings: SessionOptions) => open(settings),
    resumeSession: (sessionId: string, settings: SessionOptions) => open(settings, sessionId),
    close: closeHost,
    [Symbol.asyncDispose]: closeHost,
  };
}
