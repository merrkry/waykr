import { Effect, Option } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { resolveUserPaths } from "../config.js";
import type { HostOptions } from "../config.js";

async function start(paths: HostOptions, signal: AbortSignal) {
  const { serve } = await import("../acp/connection.js");
  const { openLocalHost } = await import("../host.js");
  const { builtInModels } = await import("../providers.js");
  await using host = await openLocalHost(
    {
      ...paths,
      discoveryDefaults: { agentsMd: true, skills: true },
    },
    builtInModels(),
  );
  const { stdio } = await import("../acp/stdio.js");
  await serve(host, stdio(process.stdin, process.stdout), signal);
}

export const acp = Command.make(
  "acp",
  {
    dataDir: Flag.String("data-dir").pipe(
      Flag.withDescription("Use this directory for history and credentials"),
      Flag.optional,
    ),
    config: Flag.String("config").pipe(
      Flag.withDescription("Read session defaults from this JSONC file"),
      Flag.optional,
    ),
    standalone: Flag.Boolean("standalone").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run in this process (default)"),
    ),
  },
  ({ dataDir, config }) =>
    Effect.gen(function* () {
      const paths = yield* resolveUserPaths({
        ...(Option.isSome(dataDir) && { dataDir: dataDir.value }),
        ...(Option.isSome(config) && { configPath: config.value }),
      });
      const controller = new AbortController();
      const running = start(paths, controller.signal);
      yield* Effect.tryPromise(() => running).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            controller.abort();
            await running.catch(() => {});
          }),
        ),
      );
    }).pipe(
      Effect.mapError(
        () =>
          new CliError.UserError({
            cause: undefined,
            userMessage: "Could not run ACP. Check the configuration and data directory.",
          }),
      ),
    ),
).pipe(Command.withDescription("Serve ACP v2 over stdio for trusted workspaces"));
