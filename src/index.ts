import { homedir } from "node:os";
import { Effect, Exit, Layer, Scope } from "effect";
import { loadContext } from "./context.js";
import { makeLocalEnvironment } from "./environment.js";
import { makeHarness } from "./harness/agent.js";
import type { AgentConfig } from "./harness/agent.js";
import { platform } from "./platform.js";
import { openSessionStore } from "./session/store.js";

export type { McpServer } from "./mcp/client.js";
export type { RunOptions, RunEvent } from "./harness/run.js";
export type { RequestRecord, RunRecord, RunResult } from "./session/runs.js";

export interface AgentOptions extends AgentConfig {
  /** Omit for a temporary database deleted on close. */
  database?: string;
  /** Local working directory. The caller supplies any required process isolation. */
  cwd?: string;
  /**
   * By default, inject ~/.agents/AGENTS.md and the ~/.agents/skills catalog,
   * then load AGENTS.md and .agents/skills from home through cwd. Outside home
   * only cwd contributes local context. Closer directories take precedence.
   * Refresh on open and after compaction. Set false to skip both global and
   * local discovery for untrusted workspaces.
   */
  context?: boolean;
}

// One handle owns one supervisor. Closing cancels the active run and releases
// its executions. Cancelling just a run leaves the supervisor available.
export async function openAgent({ database, cwd, context = true, ...options }: AgentOptions) {
  const scope = Scope.makeUnsafe();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
  try {
    const services = await Effect.runPromise(Layer.buildWithScope(platform, scope));
    const harness = await Effect.runPromise(
      Effect.gen(function* () {
        const environment = yield* makeLocalEnvironment(cwd);
        const store = database === undefined ? undefined : yield* openSessionStore(database);
        return yield* makeHarness({
          ...options,
          environment,
          ...(context && {
            loadSections: loadContext(environment.resolve("."), homedir()).pipe(
              Effect.provide(services),
            ),
          }),
          ...(store && { store }),
        });
      }).pipe(Effect.provide(services), Scope.provide(scope)),
    );
    const { sessionId, run, steer, abort, cacheStats, store } = harness;
    return {
      sessionId,
      run,
      steer,
      abort,
      cacheStats,
      getRun: (id: string) => Effect.runPromise(store.runs.get(id)),
      getRequests: (id: string, after?: number, limit?: number) =>
        Effect.runPromise(store.runs.requests(id, after, limit)),
      close,
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type Agent = Awaited<ReturnType<typeof openAgent>>;
