import { resolve } from "node:path";
import { Effect, PlatformError, Schema } from "effect";

export const SessionInfo = Schema.Struct({
  sessionId: Schema.String,
  cwd: Schema.String,
  /** Milliseconds since the Unix epoch. */
  updatedAt: Schema.Int,
});
export type SessionInfo = typeof SessionInfo.Type;

export interface ListSessionsOptions {
  /** Match this directory exactly, excluding its descendants. */
  cwd?: string;
  /** Use the previous page's nextCursor with the same filter. */
  cursor?: string;
  /** Page size, from 1 through 100. Defaults to 50. */
  limit?: number;
}

// Resolve relative paths in the caller's process, before crossing a socket.
export const listQuery = Effect.fnUntraced(function* ({
  cwd,
  cursor,
  limit = 50,
}: ListSessionsOptions) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return yield* PlatformError.badArgument({
      module: "Waykr",
      method: "listSessions",
      description: "Expected a session page size from 1 through 100",
    });
  }
  if (cwd === "") {
    return yield* PlatformError.badArgument({
      module: "Waykr",
      method: "listSessions",
      description: "Expected a working directory",
    });
  }
  return {
    ...(cwd !== undefined && { cwd: resolve(cwd) }),
    ...(cursor !== undefined && { cursor }),
    limit,
  };
});
