import { resolve } from "node:path";
import { layerNet } from "@effect/platform-node-shared/NodeSocket";
import { Context, Effect, Layer, ManagedRuntime, Schedule } from "effect";
import { RpcClient } from "effect/rpc";
import { application } from "./application.js";
import { framing, protocolVersion, service } from "./ipc/protocol.js";
import { ConnectionError, socketPath } from "./ipc/socket.js";
import { listQuery } from "./session/list.js";
import type { ListSessionsOptions } from "./session/list.js";
import { SessionError } from "./session/error.js";

export { ConnectionError } from "./ipc/socket.js";
export type { ListSessionsOptions, SessionInfo } from "./session/list.js";

export interface ConnectOptions {
  socket: string;
  /** When supplied, require the running server to have opened these paths. */
  dataDir?: string;
  configPath?: string;
}

const makeClient = RpcClient.make(service, { disableTracing: true });
const Client = Context.Service<Effect.Success<typeof makeClient>>("waykr/Client");

/** Connect once. Losing this socket never starts a replacement or retries a request. */
export async function connect(options: ConnectOptions) {
  if (options.dataDir === "" || options.configPath === "") {
    throw new ConnectionError("Expected non-empty paths");
  }
  const socket = await socketPath(options.socket, "connect");
  const transport = RpcClient.layerProtocolSocket({ retryPolicy: Schedule.recurs(0) }).pipe(
    Layer.provide(layerNet({ path: socket, openTimeout: "3 seconds" })),
    Layer.provide(framing),
  );
  const runtime = ManagedRuntime.make(
    Layer.effect(Client, makeClient).pipe(Layer.provide(transport)),
  );
  const close = () => runtime.dispose();
  try {
    const client = await runtime.runPromise(Client);
    const status = await runtime
      .runPromise(client.hello().pipe(Effect.timeout("5 seconds")))
      .catch(() => {
        throw new ConnectionError("Waykr handshake failed at " + socket);
      });
    if (status.name !== application.name || status.protocol !== protocolVersion) {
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
    return {
      status: { ...status, socket },
      async listSessions(options: ListSessionsOptions = {}) {
        const query = await Effect.runPromise(listQuery(options));
        return runtime.runPromise(
          client
            .listSessions({ protocol: protocolVersion, ...query })
            .pipe(
              Effect.mapError((error) =>
                error === "invalidCursor"
                  ? new SessionError({ code: "invalidCursor" })
                  : new ConnectionError("Could not list sessions"),
              ),
            ),
        );
      },
      close,
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
