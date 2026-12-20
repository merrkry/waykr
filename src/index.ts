import { Context, Layer, ManagedRuntime } from "effect";
import type { Effect } from "effect";
import { makeLocalAgent } from "./agent.js";
import type { AgentOptions } from "./agent.js";
import { platform } from "./platform.js";

export type { AgentOptions } from "./agent.js";
export type { McpServer } from "./mcp/client.js";
export type { RunOptions, RunEvent } from "./harness/run.js";
export type { RequestRecord, RunRecord, RunResult } from "./session/runs.js";

const LocalAgent =
  Context.Service<Effect.Success<ReturnType<typeof makeLocalAgent>>>("waykr/LocalAgent");

// One handle owns one supervisor. Closing cancels the active run and releases
// its executions. Cancelling just a run leaves the supervisor available.
export async function openAgent(options: AgentOptions) {
  const layer = Layer.effect(LocalAgent, makeLocalAgent(options)).pipe(Layer.provide(platform));
  const runtime = ManagedRuntime.make(layer);
  try {
    const { sessionId, run, steer, abort, cacheStats, store } =
      await runtime.runPromise(LocalAgent);
    return {
      sessionId,
      run,
      steer,
      abort,
      cacheStats,
      getRun: (id: string) => runtime.runPromise(store.runs.get(id)),
      getRequests: (id: string, after?: number, limit?: number) =>
        runtime.runPromise(store.runs.requests(id, after, limit)),
      close: runtime.dispose,
      [Symbol.asyncDispose]: runtime.dispose,
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
export type Agent = Awaited<ReturnType<typeof openAgent>>;
