import { make as listen } from "@effect/platform-node-shared/NodeSocketServer";
import { Effect, Layer } from "effect";
import { RpcServer } from "effect/rpc";
import { SocketServer } from "effect/socket";
import { application } from "../application.js";
import { openHost } from "../index.js";
import { SessionError } from "../session/error.js";
import { framing, protocolVersion, service } from "./protocol.js";
import { socketPath } from "./socket.js";

export const serve = Effect.fn("serve")(function* (
  socket: string,
  paths: { dataDir: string; configPath?: string },
) {
  const path = yield* Effect.tryPromise({
    try: () => socketPath(socket, "listen"),
    catch: (e) => e,
  });
  const listener = yield* listen({ path });
  const host = yield* Effect.acquireRelease(
    Effect.tryPromise(() => openHost(paths)),
    (host) => Effect.promise(() => host.close()),
  );
  const handlers = service.toLayer({
    hello: () =>
      Effect.succeed({ ...application, protocol: protocolVersion, pid: process.pid, ...paths }),
    listSessions: ({ protocol: _, ...options }) =>
      Effect.tryPromise({
        try: () => host.listSessions(options),
        catch: (error) =>
          error instanceof SessionError && error.code === "invalidCursor"
            ? ("invalidCursor" as const)
            : ("failed" as const),
      }),
  });
  const transport = RpcServer.layerProtocolSocketServer.pipe(
    Layer.provide(framing),
    Layer.provide(Layer.succeed(SocketServer.SocketServer)(listener)),
  );
  yield* Effect.sync(() => process.stderr.write("Waykr server listening on " + path + "\n"));
  return yield* RpcServer.make(service, { disableTracing: true }).pipe(
    Effect.provide(handlers),
    Effect.provide(transport),
  );
});
