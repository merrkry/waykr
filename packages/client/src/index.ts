import { resolve } from "node:path";
import { layerNet } from "@effect/platform-node-shared/NodeSocket";
import { Context, Effect, Layer, ManagedRuntime, Option, Schedule, Schema, Stream } from "effect";
import { RpcClient } from "effect/rpc";
import { SignInRequiredError } from "./auth.js";
import { defaultProcessEnv } from "./env.js";
import { remoteRuns } from "./ipc/observe.js";
import {
  fitsFrame,
  framing,
  OnDisconnect,
  protocolVersion,
  service,
  SessionSettings,
} from "./ipc/protocol.js";
import { ConnectionError, socketPath } from "./ipc/socket.js";
import { listQuery } from "./session/list.js";
import type { ListSessionsOptions } from "./session/list.js";
import { SessionError, SessionErrorCode } from "./session/error.js";

export { SignInRequiredError, SessionError, defaultProcessEnv };
export type { ExecutionInfo } from "./session/executions.js";
export type { RunOptions, RunEvent, Submission, SubmitOptions } from "./session/run.js";
export type { RunResult, RunRecord, RequestRecord } from "./session/records.js";
export type { TranscriptEvent } from "./session/events.js";
export { ConnectionError } from "./ipc/socket.js";
export type { ListSessionsOptions, SessionInfo } from "./session/list.js";

export interface ConnectOptions {
  socket: string;
  /** When supplied, require the running server to have opened these paths. */
  dataDir?: string;
  configPath?: string;
}

export interface RemoteAttachmentOptions {
  /** Applies on socket loss and client disposal. Detach reserves capacity at open.
   * Explicit session close always stops work. */
  onDisconnect?: typeof OnDisconnect.Type;
}

export interface RemoteSessionOptions
  extends RemoteAttachmentOptions, Omit<typeof SessionSettings.Type, "processEnv"> {
  /** Relative to the caller. Resume defaults to the session's last directory. */
  cwd?: string;
  /** Complete tool environment. Defaults to the caller's defaultProcessEnv(). */
  processEnv?: Readonly<Record<string, string>>;
}

export interface RemoteForkSessionOptions extends RemoteSessionOptions {
  /** Completed turn sequence in the source session. Defaults to its latest sequence. */
  throughSequence?: number;
}

const settingsFor = Schema.decodeUnknownOption(SessionSettings, { onExcessProperty: "error" });
const isPolicy = Schema.is(OnDisconnect);
const isSessionCode = Schema.is(SessionErrorCode);

function failure(error: unknown) {
  if (isSessionCode(error)) {
    return new SessionError({ code: error });
  }
  if (error === "cancelled") {
    return new DOMException("Prompt cancelled before insertion", "AbortError");
  }
  if (error === "invalidInput" || error === "tooLarge") {
    return new RangeError(
      error === "tooLarge" ? "Waykr frame limit exceeded" : "Invalid Waykr request",
    );
  }
  return error === "signInRequired"
    ? new SignInRequiredError()
    : new ConnectionError("Waykr request failed");
}

const makeClient = RpcClient.make(service, { disableTracing: true });
const Client = Context.Service<Effect.Success<typeof makeClient>>("waykr/Client");

/** Connect once. Losing this socket never starts a replacement or retries a request. */
export async function connect(options: ConnectOptions) {
  if (options.dataDir === "" || options.configPath === "") {
    throw new ConnectionError("Expected non-empty paths");
  }
  const socket = await socketPath(options.socket, "connect");
  const disconnected = new AbortController();
  const transport = RpcClient.layerProtocolSocket({ retryPolicy: Schedule.recurs(0) }).pipe(
    Layer.provide(layerNet({ path: socket, openTimeout: "3 seconds" })),
    Layer.provide(framing),
    Layer.provide(
      Layer.succeed(RpcClient.ConnectionHooks)({
        onConnect: Effect.void,
        onDisconnect: Effect.sync(() => disconnected.abort()),
      }),
    ),
  );
  const runtime = ManagedRuntime.make(
    Layer.effect(Client, makeClient).pipe(Layer.provide(transport)),
  );

  try {
    const client = await runtime.runPromise(Client);
    const status = await runtime
      .runPromise(client.hello().pipe(Effect.timeout("5 seconds")))
      .catch(() => {
        throw new ConnectionError("Waykr handshake failed at " + socket);
      });
    if (status.name !== "waykr" || status.protocol !== protocolVersion) {
      throw new ConnectionError(
        "Expected Waykr protocol " +
          protocolVersion +
          ", received " +
          status.name +
          " protocol " +
          status.protocol,
      );
    }
    if (options.dataDir !== undefined && resolve(options.dataDir) !== status.dataDir) {
      throw new ConnectionError("Server data directory does not match --data-dir");
    }
    if (options.configPath !== undefined && resolve(options.configPath) !== status.configPath) {
      throw new ConnectionError("Server configuration does not match --config");
    }
    let closing: Promise<void> | undefined;
    let usedSessions = false;
    const protocol = protocolVersion;
    async function shutdown() {
      try {
        if (usedSessions) {
          // Apply disconnect policies before returning from graceful shutdown.
          await runtime.runPromise(
            client.disconnect({ protocol }).pipe(Effect.timeout("5 seconds"), Effect.ignoreCause),
          );
        }
      } finally {
        await runtime.dispose();
      }
    }
    const close = () => (closing ??= shutdown());

    async function open(
      options: RemoteSessionOptions,
      sessionId?: string,
      fork?: { throughSequence?: number },
    ) {
      if (closing) {
        throw new ConnectionError("Waykr client closed");
      }
      const {
        cwd,
        onDisconnect = "close",
        processEnv = defaultProcessEnv(),
        ...overrides
      } = options;
      if (cwd === "") {
        throw new ConnectionError("Expected a working directory");
      }
      if (
        fork?.throughSequence !== undefined &&
        (!Number.isSafeInteger(fork.throughSequence) || fork.throughSequence < 0)
      ) {
        throw new RangeError("Invalid fork sequence");
      }
      const settings = settingsFor({ ...overrides, processEnv });
      if (Option.isNone(settings) || !isPolicy(onDisconnect)) {
        throw new ConnectionError("Invalid remote session settings");
      }
      const request = {
        protocol,
        settings: settings.value,
        onDisconnect,
        ...(cwd !== undefined && { cwd: resolve(cwd) }),
      } as const;
      if (
        !fitsFrame({
          ...request,
          sessionId,
          ...(fork?.throughSequence !== undefined && { throughSequence: fork.throughSequence }),
        })
      ) {
        throw new ConnectionError("Remote session settings exceed the protocol frame limit");
      }
      usedSessions = true;
      const opened = await runtime.runPromise(
        (sessionId === undefined
          ? client.createSession({ ...request, cwd: request.cwd ?? process.cwd() })
          : fork
            ? client.forkSession({
                ...request,
                sessionId,
                ...(fork.throughSequence !== undefined && {
                  throughSequence: fork.throughSequence,
                }),
              })
            : client.resumeSession({ ...request, sessionId })
        ).pipe(Effect.mapError(failure)),
      );
      return session(opened);
    }

    function session(opened: { handle: string; sessionId: string; cwd: string }) {
      const ref = { protocol, handle: opened.handle } as const;
      const release = () =>
        closing ?? runtime.runPromise(client.closeSession(ref).pipe(Effect.mapError(failure)));
      return {
        ...remoteRuns(client, opened.handle, opened.sessionId, failure, release),
        sessionId: opened.sessionId,
        cwd: opened.cwd,
        /** Stream the history snapshot taken when iteration starts on the server. */
        transcript() {
          return Stream.toAsyncIterable(
            client.transcript(ref, { streamBufferSize: 1 }).pipe(Stream.mapError(failure)),
          );
        },
      };
    }

    return {
      status: { ...status, socket },
      configuredDiscovery: Object.freeze({ ...status.configuredDiscovery }),
      /** Fired when the socket closes, including on explicit disposal. */
      disconnected: disconnected.signal,
      createSession: (options: RemoteSessionOptions = {}) => open(options),
      resumeSession: (sessionId: string, options: RemoteSessionOptions = {}) =>
        open(options, sessionId),
      forkSession: (
        sessionId: string,
        { throughSequence, ...options }: RemoteForkSessionOptions = {},
      ) =>
        open(options, sessionId, {
          ...(throughSequence !== undefined && { throughSequence }),
        }),
      /** Claim a live session on this server with its existing environment. */
      async attachSession(
        sessionId: string,
        { onDisconnect = "close" }: RemoteAttachmentOptions = {},
      ) {
        if (closing) {
          throw new ConnectionError("Waykr client closed");
        }
        const request = { protocol, sessionId, onDisconnect } as const;
        if (!isPolicy(onDisconnect) || !fitsFrame(request)) {
          throw new ConnectionError("Invalid attachment settings");
        }
        usedSessions = true;
        return session(
          await runtime.runPromise(client.attachSession(request).pipe(Effect.mapError(failure))),
        );
      },
      async listSessions(options: ListSessionsOptions = {}) {
        const query = await Effect.runPromise(listQuery(options));
        return runtime.runPromise(
          client.listSessions({ protocol, ...query }).pipe(Effect.mapError(failure)),
        );
      },
      async deleteSession(sessionId: string) {
        if (closing) {
          throw new ConnectionError("Waykr client closed");
        }
        const request = { protocol, sessionId } as const;
        if (!fitsFrame(request)) {
          throw new ConnectionError("Invalid deleteSession request");
        }
        await runtime.runPromise(client.deleteSession(request).pipe(Effect.mapError(failure)));
      },
      close,
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
