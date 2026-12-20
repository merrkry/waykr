import type { Models } from "@earendil-works/pi-ai";
import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Path,
  Schema,
  Scope,
} from "effect";
import { makeLocalAgent } from "./agent.js";
import type { Http } from "./auth/tokens.js";
import { Auth, readConfig } from "./config.js";
import type { HostOptions } from "./config.js";
import type { Discovery } from "./context.js";
import type { AgentConfig } from "./harness/agent.js";
import { invalid } from "./input.js";
import { platform } from "./platform.js";
import { defaultProcessEnv } from "./process/env.js";
import { prepareProvider } from "./providers.js";
import type { ListSessionsOptions } from "./session/list.js";
import { SessionError } from "./session/error.js";
import { openSessionStore } from "./session/store.js";

export interface SessionOptions extends Omit<AgentConfig, "models" | "model" | "chatGPT"> {
  model?: { provider: string; id: string };
  /** ChatGPT uses the selected account at session open unless an account number is supplied. */
  auth?: typeof Auth.Type;
  /** Base for local files and processes. Resume defaults to the last working directory.
   * The caller supplies any sandbox. */
  cwd?: string;
  discovery?: Discovery;
  /** Complete environment for shell commands, process tools and stdio MCP.
   * Defaults to defaultProcessEnv(). Provider credentials are resolved separately. */
  processEnv?: Readonly<Record<string, string>>;
}

const makeHost = Effect.fn("makeHost")(function* ({ dataDir, configPath }: HostOptions) {
  const config = configPath === undefined ? undefined : yield* readConfig(configPath);
  let database: string | undefined;
  let directory: string | undefined;
  if (dataDir !== undefined) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!dataDir) {
      return yield* invalid("Expected a data directory");
    }
    directory = path.resolve(dataDir);
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    database = path.join(directory, "history.db");
  }
  const store = yield* openSessionStore(database);
  const scope = yield* Effect.scope;
  return { store, scope, config, directory };
});

const HostService = Context.Service<Effect.Success<ReturnType<typeof makeHost>>>("waykr/Host");

export async function openLocalHost(
  options: HostOptions,
  models: Pick<Models, "getModel" | "streamSimple">,
  http: Http = fetch,
) {
  const runtime = ManagedRuntime.make(
    Layer.effect(HostService, makeHost(options)).pipe(Layer.provideMerge(platform)),
  );
  const { store, scope, config, directory } = await runtime
    .runPromise(HostService)
    .catch(async (error: unknown) => {
      await runtime.dispose();
      throw error;
    });
  let closing: Promise<void> | undefined;
  const closeHost = () => (closing ??= runtime.dispose());

  function open(settings: SessionOptions, id?: string) {
    const processEnv =
      settings.processEnv === undefined ? defaultProcessEnv() : { ...settings.processEnv };
    return runtime.runPromise(
      Effect.gen(function* () {
        const selected = settings.model ?? config?.model;
        if (!selected) {
          return yield* new SessionError({ code: "missingModel" });
        }
        const model = models.getModel(selected.provider, selected.id);
        if (!model) {
          return yield* new SessionError({ code: "unknownModel" });
        }
        const auth = settings.auth === undefined ? config?.auth : settings.auth;
        if (auth !== undefined && !Schema.is(Auth)(auth)) {
          return yield* invalid("Unknown authentication settings");
        }
        const provider = yield* prepareProvider(model, settings.inference, auth, directory, http);
        const child = yield* Scope.fork(scope);
        const build = Effect.gen(function* () {
          const { session, cwd } = yield* store.acquire(id, settings.cwd);
          const agent = yield* makeLocalAgent({
            ...settings,
            cwd,
            processEnv,
            discovery: {
              ...config?.discovery,
              ...settings.discovery,
            },
            limits: { ...config?.limits, ...settings.limits },
            ...provider,
            models,
            store,
            session,
          });
          yield* store.catalog.register(session.id, cwd);
          return { ...agent, cwd, transcript: session.transcript };
        });
        const { sessionId, cwd, run, submit, steer, abort, cacheStats, transcript } =
          yield* build.pipe(
            Scope.provide(child),
            Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
          );
        let disposed: Promise<void> | undefined;
        const close = () =>
          (disposed ??= closing ?? runtime.runPromise(Scope.close(child, Exit.void)));
        return {
          sessionId,
          cwd,
          run,
          submit,
          steer,
          abort,
          cacheStats,
          /** Snapshot of retained conversation history at the time of this call. */
          transcript,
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
    /** Explicit configuration values, before applying entry point defaults. */
    configuredDiscovery: Object.freeze({ ...config?.discovery }),
    listSessions: (options: ListSessionsOptions = {}) =>
      runtime.runPromise(store.catalog.list(options)),
    createSession: (settings: SessionOptions = {}) => open(settings),
    resumeSession: (sessionId: string, settings: SessionOptions = {}) => open(settings, sessionId),
    close: closeHost,
    [Symbol.asyncDispose]: closeHost,
  };
}
