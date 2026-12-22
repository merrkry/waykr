import { resolveUserPaths } from "@waykr/agent/platform";
import { ConnectionError, defaultSocket } from "@waykr/client/socket";
import { Console, Effect, Option } from "effect";
import { CliError, Command, Flag } from "effect/cli";

const flags = {
  socket: Flag.String("socket").pipe(
    Flag.withDescription("Unix socket path in a private directory"),
    Flag.optional,
  ),
  dataDir: Flag.String("data-dir").pipe(Flag.optional),
  config: Flag.String("config").pipe(Flag.optional),
};

const run = Effect.fn("server")(
  function* (
    { socket, dataDir, config }: Command.Command.Config.Infer<typeof flags>,
    inspect: boolean,
    logFile?: string,
  ) {
    const requested = {
      ...(Option.isSome(dataDir) && { dataDir: dataDir.value }),
      ...(Option.isSome(config) && { configPath: config.value }),
    };
    const paths = yield* resolveUserPaths(requested);
    const path = Option.isSome(socket)
      ? socket.value
      : yield* Effect.tryPromise({
          try: () => defaultSocket(paths, !inspect),
          catch: (error) => error,
        });
    if (inspect) {
      const status = yield* Effect.tryPromise({
        try: async () => {
          const { connect } = await import("../client.js");
          const expected = Option.isSome(socket) ? requested : paths;
          await using client = await connect({ socket: path, ...expected });
          return client.status;
        },
        catch: (error) => error,
      });
      yield* Console.log(JSON.stringify(status));
      return;
    }
    const { serve } = yield* Effect.promise(() => import("../ipc/server.js"));
    yield* serve(path, paths, logFile);
  },
  Effect.scoped,
  Effect.mapError(
    (error) =>
      new CliError.UserError({
        cause: undefined,
        userMessage:
          error instanceof ConnectionError
            ? error.message
            : "Check the Waykr socket, configuration and data directory",
      }),
  ),
);

const status = Command.make("status", flags, (options) => run(options, true)).pipe(
  Command.withDescription("Print the running server's identity without starting one"),
);
export const server = Command.make(
  "server",
  {
    ...flags,
    logFile: Flag.String("log-file").pipe(
      Flag.withDescription("Append NDJSON execution activity logs to this file instead of stderr"),
      Flag.optional,
    ),
  },
  ({ logFile, ...options }) => run(options, false, Option.getOrUndefined(logFile)),
).pipe(
  Command.withDescription("Run a local Waykr server in the foreground"),
  Command.withSubcommands([status]),
);
