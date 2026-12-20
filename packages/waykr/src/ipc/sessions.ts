import { randomUUID } from "node:crypto";
import { SessionError } from "@waykr/client/contract";
import type { OnDisconnect } from "@waykr/client/protocol";
import { Deferred, Effect } from "effect";
import type { Agent, AttachmentOptions } from "../index.js";

interface Entry {
  clientId: number;
  opening: Promise<Agent>;
  onDisconnect: typeof OnDisconnect.Type;
  detached: Deferred.Deferred<never, "detached">;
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

  function attached(clientId: number, handle: string) {
    const entry = owned(clientId, handle);
    if (entry.closing) {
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

  function detach(handle: string, entry: Entry) {
    return (entry.closing ??= entry.opening.then(async (agent) => {
      try {
        await agent.detach();
      } catch (error) {
        // An explicit detach without a reservation can fail at capacity.
        delete entry.closing;
        throw error;
      }
      handles.delete(handle);
      Deferred.doneUnsafe(entry.detached, Effect.fail("detached" as const));
    }));
  }

  async function disconnect(handle: string, entry: Entry) {
    try {
      if (entry.onDisconnect === "detach") {
        await detach(handle, entry);
      } else {
        await close(handle, entry);
      }
    } catch (error) {
      // The socket may disappear during an unsuccessful explicit detach.
      if (!entry.closing) {
        await close(handle, entry);
      } else if (handles.has(handle)) {
        throw error;
      }
    }
  }

  return {
    async open(
      clientId: number,
      build: (options: AttachmentOptions) => Promise<Agent>,
      onDisconnect: typeof OnDisconnect.Type = "close",
    ) {
      const handle = randomUUID();
      const opening = build({ reserveDetach: onDisconnect === "detach" });
      const entry: Entry = { clientId, opening, onDisconnect, detached: Deferred.makeUnsafe() };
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
      return attached(clientId, handle).opening;
    },
    async observe(clientId: number, handle: string) {
      const entry = attached(clientId, handle);
      return {
        agent: await entry.opening,
        detached: Deferred.await(entry.detached),
        onDisconnect: entry.onDisconnect,
      };
    },
    async close(clientId: number, handle: string) {
      await close(handle, owned(clientId, handle));
    },
    async detach(clientId: number, handle: string) {
      await detach(handle, attached(clientId, handle));
    },
    async disconnect(clientId: number) {
      const pending = [];
      for (const [handle, entry] of handles) {
        if (entry.clientId === clientId) {
          pending.push(disconnect(handle, entry));
        }
      }
      await Promise.all(pending);
    },
  };
}
