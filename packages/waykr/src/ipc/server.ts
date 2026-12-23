import { createWriteStream } from "node:fs";
import { resolve } from "node:path";
import { make as listen } from "@effect/platform-node-shared/NodeSocketServer";
import { application } from "@waykr/agent/platform";
import { SessionError, SignInRequiredError } from "@waykr/client/contract";
import { fitsFrame, framing, protocolVersion, service } from "@waykr/client/protocol";
import type { Failure } from "@waykr/client/protocol";
import { socketPath } from "@waykr/client/socket";
import { Effect, Layer, Predicate, Stream } from "effect";
import { RpcServer } from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { makeExecutions } from "./execute.js";
import { openHost } from "../index.js";
import { makeActivityLogger } from "./logger.js";
import type { ActivitySink } from "./logger.js";
import { makeSessions } from "./sessions.js";

function failure(error: unknown): Failure {
  if (error instanceof SessionError) {
    return error.code;
  }
  if (error instanceof RangeError) {
    return "invalidInput";
  }
  if (error instanceof Error && error.name === "AbortError") {
    return "cancelled";
  }
  return error instanceof SignInRequiredError ? "signInRequired" : "failed";
}

function request<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: failure });
}

// Killing a client with responses still in flight can yield ECONNRESET
// instead of EOF. Both end the connection and run its disconnect hook.
function onSocketDefect(error: unknown) {
  if (
    Socket.isSocketError(error) &&
    Predicate.hasProperty(error.reason.cause, "code") &&
    (error.reason.cause.code === "ECONNRESET" || error.reason.cause.code === "EPIPE")
  ) {
    return Effect.void;
  }
  return Effect.die(error);
}

export const serve = Effect.fn("serve")(function* (
  socket: string,
  paths: { dataDir: string; configPath?: string },
  logFile?: string,
) {
  const path = yield* Effect.tryPromise({
    try: () => socketPath(socket, "listen"),
    catch: (e) => e,
  });
  const listener = yield* listen({ path });
  const sink: ActivitySink = logFile
    ? yield* Effect.acquireRelease(
        Effect.sync(() => createWriteStream(resolve(logFile), { flags: "a", mode: 0o600 })),
        (stream) =>
          Effect.promise(
            () =>
              new Promise<void>((done) => {
                if (stream.closed || stream.destroyed) {
                  done();
                  return;
                }
                stream.once("close", done);
                stream.once("error", () => done());
                stream.end();
              }),
          ),
      )
    : process.stderr;
  const activity = yield* Effect.acquireRelease(
    Effect.sync(() => makeActivityLogger(sink)),
    (logger) => Effect.promise(() => logger.flush()),
  );
  const host = yield* Effect.acquireRelease(
    Effect.tryPromise(() => openHost({ ...paths, onActivity: activity.log })),
    (host) => Effect.promise(() => host.close()),
  );
  const sessions = makeSessions();
  const executions = makeExecutions(failure);
  const handlers = service.toLayer({
    hello: () =>
      Effect.succeed({
        ...application,
        protocol: protocolVersion,
        pid: process.pid,
        ...paths,
        configuredDiscovery: host.configuredDiscovery,
        resourceUsage: host.resourceUsage(),
      }),
    listSessions: ({ protocol: _, ...options }) => request(() => host.listSessions(options)),
    createSession: ({ cwd, settings, onDisconnect }, { client }) =>
      request(() =>
        sessions.open(
          client.id,
          (policy) => host.createSession({ ...settings, cwd, ...policy }),
          onDisconnect,
        ),
      ),
    resumeSession: ({ sessionId, cwd, settings, onDisconnect }, { client }) =>
      request(() =>
        sessions.open(
          client.id,
          (policy) =>
            host.resumeSession(sessionId, {
              ...settings,
              ...(cwd !== undefined && { cwd }),
              ...policy,
            }),
          onDisconnect,
        ),
      ),
    forkSession: ({ sessionId, throughSequence, cwd, settings, onDisconnect }, { client }) =>
      request(() =>
        sessions.open(
          client.id,
          (policy) =>
            host.forkSession(sessionId, {
              ...settings,
              ...(throughSequence !== undefined && { throughSequence }),
              ...(cwd !== undefined && { cwd }),
              ...policy,
            }),
          onDisconnect,
        ),
      ),
    attachSession: ({ sessionId, onDisconnect }, { client }) =>
      request(() =>
        sessions.open(client.id, (policy) => host.attachSession(sessionId, policy), onDisconnect),
      ),
    detachSession: ({ handle }, { client }) => request(() => sessions.detach(client.id, handle)),
    currentRunId: ({ handle }, { client }) =>
      request(async () => (await (await sessions.get(client.id, handle)).currentRunId()) ?? null),
    waitForRun: ({ handle, runId }, { client }) =>
      Effect.gen(function* () {
        const { agent, detached } = yield* request(() => sessions.observe(client.id, handle));
        return yield* request(async () => (await agent.waitForRun(runId)) ?? null).pipe(
          Effect.raceFirst(detached),
        );
      }),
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
    execute: (input, { client }) =>
      Stream.unwrap(
        request(async () => {
          const { agent, detached, onDisconnect } = await sessions.observe(client.id, input.handle);
          return executions
            .execute(client.id, agent, input, onDisconnect)
            .pipe(Stream.interruptWhen(detached));
        }),
      ),
    control: ({ handle, operation, action }, { client }) =>
      Effect.sync(() => executions.control(client.id, handle, operation, action)),
    abort: ({ handle, runId }, { client }) =>
      request(async () => (await sessions.get(client.id, handle)).abort(runId)),
    steer: ({ handle, content }, { client }) =>
      request(async () => (await sessions.get(client.id, handle)).steer(content)),
    executions: ({ handle, watch }, { client }) =>
      request(async () => (await sessions.get(client.id, handle)).executions(watch)).pipe(
        Effect.flatMap((items) =>
          fitsFrame(items) ? Effect.succeed(items) : Effect.fail("tooLarge" as const),
        ),
      ),
    cancelExecution: ({ handle, id }, { client }) =>
      request(async () => (await sessions.get(client.id, handle)).cancelExecution(id)),
    cacheStats: ({ handle }, { client }) =>
      request(async () => (await sessions.get(client.id, handle)).cacheStats()),
    getRun: ({ handle, runId }, { client }) =>
      request(async () => {
        const agent = await sessions.get(client.id, handle);
        return (await agent.getRun(runId)) ?? null;
      }),
    getRequests: ({ handle, runId, after, limit }, { client }) =>
      request(async () => {
        const agent = await sessions.get(client.id, handle);
        if (limit < 1 || limit > 100 || after < 0) {
          throw new RangeError();
        }
        return agent.getRequests(runId, after, limit);
      }),
    closeSession: ({ handle }, { client }) => request(() => sessions.close(client.id, handle)),
    deleteSession: ({ sessionId }) => request(() => host.deleteSession(sessionId)),
    disconnect: (_, { client }) => request(() => sessions.disconnect(client.id)),
  });
  const transport = RpcServer.layerProtocolSocketServer.pipe(
    Layer.provide(framing),
    Layer.provide(
      Layer.succeed(SocketServer.SocketServer)({
        address: listener.address,
        run: (handler) =>
          listener.run((socket) => handler(socket).pipe(Effect.catchDefect(onSocketDefect))),
      }),
    ),
  );
  yield* Effect.sync(() => process.stderr.write("Waykr server listening on " + path + "\n"));
  return yield* RpcServer.make(service, {
    disableTracing: true,
    onDisconnect: (id) => Effect.promise(() => sessions.disconnect(id)),
  }).pipe(Effect.provide(handlers), Effect.provide(transport));
});
