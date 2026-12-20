import { Effect } from "effect";
import type { Layer, Scope } from "effect";
import { platform } from "@waykr/agent/platform";
import { makeLocalEnvironment } from "#agent/environment.js";
import { makeLocalAgent } from "#agent/agent.js";
import type { AgentConfig, HarnessOptions } from "#agent/harness/agent.js";
import { makeRuntime } from "#agent/runtime.js";
import type { RuntimeOptions } from "#agent/runtime.js";
import { openSessionStore } from "#agent/session/store.js";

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
