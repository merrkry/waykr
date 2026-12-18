import { Effect, Exit, Layer, Scope } from "effect";
import { makeLocalEnvironment } from "./environment.js";
import { makeHarness } from "./harness/agent.js";
import type { HarnessOptions } from "./harness/agent.js";
import { platform } from "./platform.js";
import { openSessionStore } from "./session/store.js";

export type { RunOptions, RunEvent } from "./harness/run.js";
export type { RequestRecord, RunRecord, RunResult } from "./session/runs.js";
export type { StreamFn } from "./harness/provider.js";

export interface AgentOptions extends Omit<HarnessOptions, "store" | "environment" | "bindings"> {
  /** Omit for a temporary database deleted on close. */
  database?: string;
  /** Local working directory. The caller supplies any required process isolation. */
  cwd?: string;
}

// One handle owns one supervisor. Closing cancels the active run and releases
// its executions. Cancelling just a run leaves the supervisor available.
export async function openAgent({ database, cwd, ...options }: AgentOptions) {
  const scope = Scope.makeUnsafe();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
  try {
    const services = await Effect.runPromise(Layer.buildWithScope(platform, scope));
    const harness = await Effect.runPromise(
      Effect.gen(function* () {
        const environment = yield* makeLocalEnvironment(cwd);
        const store = database === undefined ? undefined : yield* openSessionStore(database);
        return yield* makeHarness({ ...options, environment, ...(store && { store }) });
      }).pipe(Effect.provide(services), Scope.provide(scope)),
    );
    const { sessionId, run, steer, abort, subscribe, cacheStats, store } = harness;
    return {
      sessionId,
      run,
      steer,
      abort,
      subscribe,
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
