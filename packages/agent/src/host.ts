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
import { makeDiagnostics } from "./diagnostics.js";
import type { DiagnosticSink } from "./diagnostics.js";
import { makeToolEnvironment } from "./environment.js";
import type { ToolEnvironment } from "./environment.js";
import { makeLocalAgent } from "./agent.js";
import type { Http } from "./auth/tokens.js";
import { readConfig } from "./config.js";
import type { PathOptions } from "./config.js";
import { makeHandles } from "./session/handles.js";
import type { AttachmentOptions, DetachedOptions } from "./session/handles.js";
import type { Discovery } from "./context.js";
import type { AgentConfig } from "./harness/agent.js";
import { invalid } from "./input.js";
import { makeResources } from "./resources.js";
import type { HostLimits } from "./resources.js";
import { platform } from "./platform.js";
import { prepareProvider } from "./providers.js";
import { openSessionStore, openTrialStore } from "./session/store.js";

export interface HostOptions extends PathOptions {
  /** Use one adapter for every session on this host, including resume.
   * Open a fresh host per isolation boundary. Sessions can query each other's
   * history. With an adapter, dataDir only supplies host credentials.
   * Config and inference stay on the host.
   * Session cwd, processEnv, MCP and local discovery are unavailable. */
  environment?: ToolEnvironment;
  /** Retain an isolated tool environment's history, runs, requests and
   * best-effort diagnostics in a new private directory on the host.
   * The parent must exist. Omit for temporary adapter history. */
  trialDir?: string;
  detached?: DetachedOptions;
  /** Best effort across all sessions. Return promptly or use a promise for I/O.
   * Writes are serial. Beyond 256 queued records new arrivals are dropped.
   * diagnostics_dropped counts losses since the last successful report.
   * Close allows 250 ms to drain before aborting the current write. */
  onDiagnostic?: DiagnosticSink;
  /** Shared execution budgets. Supplied fields override the JSONC file. */
  hostLimits?: HostLimits;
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

const makeHost = Effect.fn("makeHost")(function* (options: HostOptions) {
  const { dataDir, configPath, hostLimits, onDiagnostic } = options;
  let environment;
  if ("environment" in options) {
    if (!options.environment) {
      return yield* invalid("Expected a tool environment");
    }
    environment = yield* makeToolEnvironment(options.environment);
  }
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
    if (!environment) {
      database = path.join(directory, "history.db");
    }
  }
  if (options.trialDir !== undefined && !environment) {
    return yield* invalid("A trial directory requires a tool environment");
  }
  const { store, diagnostics } =
    options.trialDir === undefined
      ? {
          store: yield* openSessionStore(database),
          diagnostics: onDiagnostic && (yield* makeDiagnostics(onDiagnostic)),
        }
      : yield* openTrialStore(options.trialDir, onDiagnostic);
  const scope = yield* Effect.scope;
  return { store, scope, config, directory, resources, diagnostics, environment };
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
  const { store, scope, config, directory, resources, diagnostics, environment } = await runtime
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

  function build(settings: SessionOptions, id?: string) {
    const tools = environment
      ? { environment }
      : {
          processEnv:
            settings.processEnv === undefined ? defaultProcessEnv() : { ...settings.processEnv },
        };
    return runtime.runPromise(
      Effect.gen(function* () {
        const discovery = { ...config?.discovery, ...settings.discovery };
        if ("environment" in settings) {
          return yield* invalid("Set environment on openHost");
        }
        if (
          environment &&
          (settings.cwd !== undefined ||
            settings.processEnv !== undefined ||
            settings.mcpServers !== undefined ||
            discovery.agentsMd ||
            discovery.skills)
        ) {
          return yield* invalid(
            "Tool environments do not support session cwd, processEnv, MCP or local discovery",
          );
        }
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
          const { session, cwd } = yield* store.acquire(id, settings.cwd, environment?.cwd);
          const agent = yield* makeLocalAgent({
            ...settings,
            resources,
            diagnose: diagnostics?.diagnose,
            cwd,
            ...tools,
            discovery,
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
        return {
          ...live,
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
  return {
    /** Logical reservations and retained bytes across all sessions, including detached work. */
    resourceUsage: resources.usage,
    /** Includes failed writes and records abandoned at shutdown. */
    droppedDiagnostics: () => diagnostics?.dropped() ?? 0,
    /** Explicit configuration values, before applying entry point defaults. */
    configuredDiscovery: Object.freeze({ ...config?.discovery }),
    listSessions: (options: ListSessionsOptions = {}) =>
      runtime.runPromise(store.catalog.list(options)),
    createSession: (settings: SessionOptions = {}) => open(settings),
    resumeSession: (sessionId: string, settings: SessionOptions = {}) => open(settings, sessionId),
    attachSession: handles.attachSession,
    close: closeHost,
    [Symbol.asyncDispose]: closeHost,
  };
}
