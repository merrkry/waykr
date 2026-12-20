import { Effect } from "effect";
import type { Layer, Scope } from "effect";
import { platform } from "../../src/platform.js";
import { makeLocalEnvironment } from "../../src/environment.js";
import { makeLocalAgent } from "../../src/agent.js";
import type { AgentConfig, HarnessOptions } from "../../src/harness/agent.js";
import { makeRuntime } from "../../src/runtime.js";
import type { RuntimeOptions } from "../../src/runtime.js";
import { openSessionStore } from "../../src/session/store.js";

export const testRuntime = Effect.fnUntraced(function* (
  options: Omit<RuntimeOptions, "environment"> = {},
) {
  return yield* makeRuntime({ ...options, environment: yield* makeLocalEnvironment() });
});

export const testHarness = Effect.fnUntraced(function* (
  options: AgentConfig & Partial<Omit<HarnessOptions, "session">> & { sessionId?: string },
) {
  const store = options.store ?? (yield* openSessionStore());
  return yield* makeLocalAgent({
    ...options,
    store,
    session: yield* store.open(options.sessionId),
  });
});

export async function runScenario<A, E>(
  scenario: Effect.Effect<A, E, Layer.Success<typeof platform> | Scope.Scope>,
) {
  const result = await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
  console.log(process.versions.bun ? "bun" : "node");
  return result;
}
