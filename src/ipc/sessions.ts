import { randomUUID } from "node:crypto";
import type { Agent } from "../index.js";
import { SessionError } from "../session/error.js";

interface Entry {
  clientId: number;
  opening: Promise<Agent>;
  closing?: Promise<void>;
}

/** Each open gets a new handle, even when the same client resumes the same history. */
export function makeSessions() {
  const handles = new Map<string, Entry>();

  function owned(clientId: number, handle: string) {
    const entry = handles.get(handle);
    if (!entry || entry.clientId !== clientId) {
      throw new SessionError({ code: "notFound" });
    }
    return entry;
  }

  function close(handle: string, entry: Entry) {
    return (entry.closing ??= entry.opening
      .then(
        (agent) => agent.close(),
        () => {},
      )
      .finally(() => handles.delete(handle)));
  }

  return {
    async open(clientId: number, opening: Promise<Agent>) {
      const handle = randomUUID();
      const entry: Entry = { clientId, opening };
      // Register before awaiting. The RPC fiber may be interrupted while
      // the embedded host is still acquiring the session's writer lock.
      handles.set(handle, entry);
      try {
        const { sessionId, cwd } = await opening;
        return { handle, sessionId, cwd };
      } catch (error) {
        handles.delete(handle);
        throw error;
      }
    },
    async get(clientId: number, handle: string) {
      const entry = owned(clientId, handle);
      if (entry.closing) {
        throw new SessionError({ code: "notFound" });
      }
      return entry.opening;
    },
    async close(clientId: number, handle: string) {
      await close(handle, owned(clientId, handle));
    },
    async disconnect(clientId: number) {
      const pending = [];
      for (const [handle, entry] of handles) {
        if (entry.clientId === clientId) {
          pending.push(close(handle, entry));
        }
      }
      await Promise.all(pending);
    },
  };
}
