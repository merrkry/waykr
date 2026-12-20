import { ConfigProvider, Effect, Schema } from "effect";
import { Config, resolveUserPaths } from "./config.js";
import { builtInModels } from "./providers.js";
import { platform } from "./platform.js";
import { openLocalHost } from "./host.js";
import type { PathOptions } from "./config.js";
import type { HostOptions } from "./host.js";

export { chatGPT } from "./auth/chatgpt.js";
export { SignInRequiredError } from "./auth/error.js";
export type { LoginOptions as ChatGPTLoginOptions } from "./auth/authorize.js";
export type { Account as ChatGPTAccount } from "./auth/store.js";
export { defaultProcessEnv } from "./process/env.js";
export type { Discovery } from "./context.js";
export type { PathOptions } from "./config.js";
export type { HostOptions, SessionOptions } from "./host.js";
export type { McpServer } from "./mcp/client.js";
export type { Submission, SubmitOptions } from "./harness/submission.js";
export type { RunOptions, RunEvent } from "./harness/run.js";
export { SessionError } from "./session/error.js";
export type { ListSessionsOptions, SessionInfo } from "./session/list.js";
export type { RequestRecord, RunRecord, RunResult } from "./session/records.js";
export type { TranscriptEvent } from "./session/events.js";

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
export type { Agent, AttachmentOptions, DetachedOptions } from "./session/handles.js";
