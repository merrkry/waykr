import type { Models } from "@earendil-works/pi-ai";
import { Auth, SessionError, defaultProcessEnv } from "@waykr/client/contract";
import type { ListSessionsOptions } from "@waykr/client/contract";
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
import { readConfig } from "./config.js";
import type { PathOptions } from "./config.js";
import { makeHandles } from "./session/handles.js";
import type { AttachmentOptions, DetachedOptions, SwitchModelOptions } from "./session/handles.js";
import type { ExecutionActivity } from "./execution/supervisor.js";
import type { Discovery } from "./context.js";
import type { AgentConfig } from "./harness/agent.js";
import { invalid } from "./input.js";
import { makeResources } from "./resources.js";
import type { HostLimits } from "./resources.js";
import { platform } from "./platform.js";
import { prepareProvider } from "./providers.js";
import { openSessionStore } from "./session/store.js";

export interface HostActivityEvent extends ExecutionActivity {
  readonly sessionId: string;
}

export interface HostOptions extends PathOptions {
  detached?: DetachedOptions;
  /** Shared execution budgets. Supplied fields override the JSONC file. */
  hostLimits?: HostLimits;
  /** Supervisor-level execution lifecycle hook, independent of runs and observations. */
  onActivity?: (event: HostActivityEvent) => void;
}

export interface SessionOptions
  extends AttachmentOptions, Omit<AgentConfig, "models" | "model" | "chatGPT"> {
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

export interface ForkSessionOptions extends SessionOptions {
  /** Completed turn sequence in the source session. Defaults to its latest sequence. */
  throughSequence?: number;
}

const makeHost = Effect.fn("makeHost")(function* ({
  dataDir,
  configPath,
  hostLimits,
}: HostOptions) {
  const config = configPath === undefined ? undefined : yield* readConfig(configPath);
  const resources = makeResources({ ...config?.hostLimits, ...hostLimits });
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
  return { store, scope, config, directory, resources };
});

const HostService = Context.Service<Effect.Success<ReturnType<typeof makeHost>>>("waykr/Host");

export async function openLocalHost(
  options: HostOptions,
  models: Pick<Models, "getModel" | "streamSimple">,
  http: Http = fetch,
) {
  const handles = makeHandles(options.detached);
  const runtime = ManagedRuntime.make(
    Layer.effect(HostService, makeHost(options)).pipe(Layer.provideMerge(platform)),
  );
  const { store, scope, config, directory, resources } = await runtime
    .runPromise(HostService)
    .catch(async (error: unknown) => {
      await runtime.dispose();
      throw error;
    });
  let closing: Promise<void> | undefined;
  function closeHost() {
    handles.shutdown();
    return (closing ??= runtime.dispose());
  }

  function build(
    settings: SessionOptions,
    id?: string,
    forkFrom?: { sourceId: string; throughSequence?: number },
  ) {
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
        if (settings.cwd !== undefined) {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          if (!settings.cwd) {
            return yield* invalid("Expected a working directory");
          }
          const resolved = path.resolve(settings.cwd);
          if ((yield* fs.stat(resolved)).type !== "Directory") {
            return yield* invalid("Expected a working directory: " + resolved);
          }
        }
        const targetId = forkFrom
          ? yield* store.fork(forkFrom.sourceId, forkFrom.throughSequence)
          : id;
        const child = yield* Scope.fork(scope);
        const build = Effect.gen(function* () {
          const { session, cwd } = yield* store.acquire(targetId, settings.cwd);
          const reportActivity = options.onActivity;
          const agent = yield* makeLocalAgent({
            ...settings,
            resources,
            cwd,
            processEnv,
            onActivity: reportActivity
              ? (event) => reportActivity({ ...event, sessionId: session.id })
              : undefined,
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
        const live = yield* build.pipe(
          Scope.provide(child),
          Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
        );
        async function getRun(runId: string) {
          const record = await runtime.runPromise(store.runs.get(runId));
          return record?.sessionId === live.sessionId ? record : undefined;
        }
        async function switchModel(target: SwitchModelOptions) {
          const resolved = await runtime.runPromise(
            Effect.gen(function* () {
              const nextModel = models.getModel(target.model.provider, target.model.id);
              if (!nextModel) {
                return yield* new SessionError({ code: "unknownModel" });
              }
              const nextAuth = target.auth === undefined ? config?.auth : target.auth;
              if (nextAuth !== undefined && !Schema.is(Auth)(nextAuth)) {
                return yield* invalid("Unknown authentication settings");
              }
              return yield* prepareProvider(nextModel, target.inference, nextAuth, directory, http);
            }),
          );
          return live.switchModel({
            ...resolved,
            ...(target.inference !== undefined && { inference: target.inference }),
            ...(target.handoff !== undefined && { handoff: target.handoff }),
            ...(target.preserveSupervisor !== undefined && {
              preserveSupervisor: target.preserveSupervisor,
            }),
            ...(target.reason !== undefined && { reason: target.reason }),
          });
        }
        return {
          ...live,
          switchModel,
          getRun,
          async getRequests(runId: string, after?: number, limit?: number) {
            if (!(await getRun(runId))) {
              return [];
            }
            return runtime.runPromise(store.runs.requests(runId, after, limit));
          },
          close: () => closing ?? runtime.runPromise(Scope.close(child, Exit.void)),
        };
      }),
    );
  }
  function open({ reserveDetach = false, ...settings }: SessionOptions, id?: string) {
    return handles.open({ reserveDetach }, () => build(settings, id));
  }
  function forkSession(
    sessionId: string,
    { reserveDetach = false, throughSequence, ...settings }: ForkSessionOptions = {},
  ) {
    return handles.open({ reserveDetach }, () =>
      build(settings, undefined, {
        sourceId: sessionId,
        ...(throughSequence !== undefined && { throughSequence }),
      }),
    );
  }
  return {
    /** Logical reservations and retained bytes across all sessions, including detached work. */
    resourceUsage: resources.usage,
    /** Explicit configuration values, before applying entry point defaults. */
    configuredDiscovery: Object.freeze({ ...config?.discovery }),
    listSessions: (options: ListSessionsOptions = {}) =>
      runtime.runPromise(store.catalog.list(options)),
    createSession: (settings: SessionOptions = {}) => open(settings),
    resumeSession: (sessionId: string, settings: SessionOptions = {}) => open(settings, sessionId),
    forkSession,
    /** Export a consistent snapshot of one session's events, runs and request diagnostics. */
    exportSession: (sessionId: string) => runtime.runPromise(store.exportSession(sessionId)),
    /** Delete an inactive session and its diagnostics without disturbing surviving forks. */
    deleteSession: (sessionId: string) => runtime.runPromise(store.remove(sessionId)),
    attachSession: handles.attachSession,
    close: closeHost,
    [Symbol.asyncDispose]: closeHost,
  };
}
