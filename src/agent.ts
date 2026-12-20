import { homedir } from "node:os";
import { Effect } from "effect";
import { loadContext } from "./context.js";
import { makeLocalEnvironment } from "./environment.js";
import { makeHarness } from "./harness/agent.js";
import type { AgentConfig } from "./harness/agent.js";
import { openSessionStore } from "./session/store.js";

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

export const makeLocalAgent = Effect.fn("makeLocalAgent")(function* ({
  database,
  cwd,
  context = true,
  ...options
}: AgentOptions) {
  if (options.sessionId !== undefined && database === undefined) {
    return yield* Effect.fail(new Error("Reopening a session requires its store"));
  }
  const environment = yield* makeLocalEnvironment(cwd);
  const store = yield* openSessionStore(database);
  const sections = loadContext(environment.resolve("."), homedir());
  const services = yield* Effect.context<Effect.Services<typeof sections>>();
  return yield* makeHarness({
    ...options,
    environment,
    store,
    ...(context && { loadSections: Effect.provideContext(sections, services) }),
  });
});
