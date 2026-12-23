import { ConfigProvider, Effect, Schema } from "effect";
import { Config, resolveUserPaths } from "./config.js";
import { builtInModels } from "./providers.js";
import { platform } from "./platform.js";
import { openLocalHost } from "./host.js";
import type { PathOptions } from "./config.js";
import type { HostOptions } from "./host.js";

export { SessionError, SignInRequiredError, defaultProcessEnv } from "@waykr/client/contract";
export type {
  ExecutionInfo,
  ListSessionsOptions,
  RequestRecord,
  RunEvent,
  RunOptions,
  RunRecord,
  RunResult,
  SessionInfo,
  Submission,
  SubmitOptions,
  TranscriptEvent,
} from "@waykr/client/contract";
export * from "./auth.js";
export type { Discovery } from "./context.js";
export type { PathOptions } from "./config.js";
export type { HostLimits } from "./resources.js";
export type { ExecutionActivity } from "./execution/supervisor.js";
export type { ForkSessionOptions, HostActivityEvent, HostOptions, SessionOptions } from "./host.js";
export type { McpServer } from "./mcp/client.js";

/** Resolve the user's storage and optional configuration paths without opening a host. */
export function userPaths(overrides: PathOptions = {}) {
  // Effect's default provider caches the environment after its first lookup.
  return Effect.runPromise(
    resolveUserPaths(overrides).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({ ...process.env }),
      ),
      Effect.provide(platform),
    ),
  );
}

export function configSchema() {
  return Schema.toJsonSchemaDocument(Config, { onExcessProperty: "error" }).schema;
}

/** Open an embedded host. Closing it stops all sessions before releasing storage. */
export function openHost(options: HostOptions = {}) {
  return openLocalHost(options, builtInModels());
}
export type Host = Awaited<ReturnType<typeof openHost>>;
export type { SessionExport } from "./session/store.js";
export type { SwitchOutcome } from "./harness/agent.js";
export type {
  Agent,
  AttachmentOptions,
  DetachedOptions,
  SwitchModelOptions,
} from "./session/handles.js";
