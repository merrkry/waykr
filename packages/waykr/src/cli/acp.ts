import { resolveUserPaths } from "@waykr/agent/platform";
import type { PathOptions } from "@waykr/agent/platform";
import { ConnectionError } from "@waykr/client/socket";
import { Effect, Option } from "effect";
import { CliError, Command, Flag } from "effect/cli";

async function start(paths: PathOptions, socket: string | undefined, signal: AbortSignal) {
  const { serve } = await import("../acp/connection.js");
  const { stdio } = await import("../acp/stdio.js");
  if (socket === undefined) {
    const { openHost } = await import("../index.js");
    await using host = await openHost(paths);
    await serve(host, stdio(process.stdin, process.stdout), signal);
    return;
  }
  const { connect } = await import("../client.js");
  await using client = await connect({ socket, ...paths });
  const lifetime = AbortSignal.any([signal, client.disconnected]);
  try {
    await serve(client, stdio(process.stdin, process.stdout), lifetime);
  } catch (error) {
    if (!client.disconnected.aborted) {
      throw error;
    }
  }
  if (client.disconnected.aborted && !signal.aborted) {
    throw new ConnectionError("Lost connection to Waykr server at " + client.status.socket);
  }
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
    server: Flag.String("server").pipe(
      Flag.withDescription("Connect to a running Waykr server at this Unix socket"),
      Flag.optional,
    ),
  },
  ({ dataDir, config, standalone, server }) =>
    Effect.gen(function* () {
      const socket = Option.getOrUndefined(server);
      if (standalone && socket !== undefined) {
        return yield* Effect.fail(new ConnectionError("Choose either --standalone or --server"));
      }
      const requested = {
        ...(Option.isSome(dataDir) && { dataDir: dataDir.value }),
        ...(Option.isSome(config) && { configPath: config.value }),
      };
      // An explicit server owns its defaults. The caller only asserts paths it supplied.
      const paths = socket === undefined ? yield* resolveUserPaths(requested) : requested;
      const controller = new AbortController();
      const running = start(paths, socket, controller.signal);
      yield* Effect.tryPromise({ try: () => running, catch: (error) => error }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            controller.abort();
            await running.catch(() => {});
          }),
        ),
      );
    }).pipe(
      Effect.mapError(
        (error) =>
          new CliError.UserError({
            cause: undefined,
            userMessage:
              error instanceof ConnectionError
                ? error.message
                : "Could not run ACP. Check the configuration and data directory.",
          }),
      ),
    ),
).pipe(Command.withDescription("Serve ACP v2 over stdio for trusted workspaces"));
