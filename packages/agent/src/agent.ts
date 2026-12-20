import { homedir } from "node:os";
import { Effect } from "effect";
import { loadContext } from "./context.js";
import type { Discovery } from "./context.js";
import { makeLocalEnvironment } from "./environment.js";
import { makeHarness } from "./harness/agent.js";
import type { HarnessOptions } from "./harness/agent.js";

type LocalOptions = Omit<HarnessOptions, "environment"> & {
  cwd?: string;
  processEnv?: Readonly<Record<string, string>>;
  discovery?: Discovery;
  environment?: HarnessOptions["environment"];
};

export const makeLocalAgent = Effect.fn("makeLocalAgent")(function* ({
  cwd,
  processEnv,
  discovery,
  environment,
  ...options
}: LocalOptions) {
  const local = environment ?? (yield* makeLocalEnvironment(cwd, processEnv));
  if (!discovery?.agentsMd && !discovery?.skills) {
    return yield* makeHarness({ ...options, environment: local });
  }
  const sections = loadContext(local.resolve("."), homedir(), { ...discovery });
  const services = yield* Effect.context<Effect.Services<typeof sections>>();
  return yield* makeHarness({
    ...options,
    environment: local,
    loadSections: Effect.provideContext(sections, services),
  });
});
