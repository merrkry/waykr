import { make as listen } from "@effect/platform-node-shared/NodeSocketServer";
import { Effect, Layer, Stream } from "effect";
import { RpcServer } from "effect/rpc";
import { SocketServer } from "effect/socket";
import { application } from "../application.js";
import { SignInRequiredError } from "../auth/error.js";
import { openHost } from "../index.js";
import { SessionError } from "../session/error.js";
import { fitsFrame, framing, protocolVersion, service } from "./protocol.js";
import type { Failure } from "./protocol.js";
import { makeSessions } from "./sessions.js";
import { socketPath } from "./socket.js";

function failure(error: unknown): Failure {
  if (error instanceof SessionError) {
    return error.code;
  }
  return error instanceof SignInRequiredError ? "signInRequired" : "failed";
}

function request<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: failure });
}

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
  const sessions = makeSessions();
  const handlers = service.toLayer({
    hello: () =>
      Effect.succeed({ ...application, protocol: protocolVersion, pid: process.pid, ...paths }),
    listSessions: ({ protocol: _, ...options }) => request(() => host.listSessions(options)),
    createSession: ({ cwd, settings }, { client }) =>
      request(() => sessions.open(client.id, host.createSession({ ...settings, cwd }))),
    resumeSession: ({ sessionId, cwd, settings }, { client }) =>
      request(() =>
        sessions.open(
          client.id,
          host.resumeSession(sessionId, {
            ...settings,
            ...(cwd !== undefined && { cwd }),
          }),
        ),
      ),
    transcript: ({ handle }, { client }) =>
      Stream.unwrap(
        request(async () => {
          const agent = await sessions.get(client.id, handle);
          return Stream.fromAsyncIterable(agent.transcript(), failure).pipe(
            Stream.mapEffect((event) =>
              fitsFrame(event) ? Effect.succeed(event) : Effect.fail("failed" as const),
            ),
          );
        }),
      ),
    closeSession: ({ handle }, { client }) => request(() => sessions.close(client.id, handle)),
    closeSessions: (_, { client }) => request(() => sessions.disconnect(client.id)),
  });
  const transport = RpcServer.layerProtocolSocketServer.pipe(
    Layer.provide(framing),
    Layer.provide(Layer.succeed(SocketServer.SocketServer)(listener)),
  );
  yield* Effect.sync(() => process.stderr.write("Waykr server listening on " + path + "\n"));
  return yield* RpcServer.make(service, {
    disableTracing: true,
    onDisconnect: (id) => Effect.promise(() => sessions.disconnect(id)),
  }).pipe(Effect.provide(handlers), Effect.provide(transport));
});
