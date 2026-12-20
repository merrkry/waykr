import { expect, it } from "@effect/vitest";
import { openHost } from "../index.js";
import type { Agent } from "../index.js";
import { makeSessions } from "./sessions.js";

const options = { model: { provider: "openai", id: "gpt-5.2" } };

it("releases a session that finishes opening after its caller disconnects", async () => {
  await using host = await openHost();
  const sessions = makeSessions();
  const pending = Promise.withResolvers<Agent>();
  const opening = sessions.open(1, () => pending.promise);
  const closed = sessions.disconnect(1);
  pending.resolve(host.createSession(options));
  const { handle, sessionId } = await opening;
  await closed;
  await expect(sessions.get(1, handle)).rejects.toMatchObject({ code: "notFound" });
  await using resumed = await host.resumeSession(sessionId, options);
  expect(resumed.sessionId).toBe(sessionId);
});

it("checks both the connection and the handle for reads and closes", async () => {
  await using host = await openHost();
  const sessions = makeSessions();
  const first = await sessions.open(1, () => host.createSession(options));
  await expect(sessions.get(2, first.handle)).rejects.toMatchObject({ code: "notFound" });
  await expect(sessions.close(2, first.handle)).rejects.toMatchObject({ code: "notFound" });
  await sessions.close(1, first.handle);
  const next = await sessions.open(1, () => host.resumeSession(first.sessionId, options));
  await expect(sessions.close(1, first.handle)).rejects.toMatchObject({ code: "notFound" });
  expect((await sessions.get(1, next.handle)).sessionId).toBe(first.sessionId);
  await sessions.disconnect(1);
});

it("reserves detach capacity before opening and transfers it on attachment", async () => {
  await using host = await openHost({ detached: { maxSessions: 1 } });
  const sessions = makeSessions();
  const reserve = () =>
    sessions.open(1, (policy) => host.createSession({ ...options, ...policy }), "detach");
  await expect(
    sessions.open(1, (policy) => host.createSession(policy), "detach"),
  ).rejects.toMatchObject({ code: "missingModel" });
  const first = reserve();
  await expect(reserve()).rejects.toMatchObject({ code: "detachLimit" });
  const { sessionId } = await first;
  const second = await sessions.open(2, () => host.createSession(options));
  await expect(sessions.detach(1, second.handle)).rejects.toMatchObject({ code: "notFound" });
  await expect(sessions.detach(2, second.handle)).rejects.toMatchObject({ code: "detachLimit" });
  expect((await sessions.get(2, second.handle)).sessionId).toBe(second.sessionId);
  await sessions.disconnect(1);
  const next = await sessions.open(3, (policy) => host.attachSession(sessionId, policy), "detach");
  await expect(reserve()).rejects.toMatchObject({ code: "detachLimit" });
  await sessions.close(3, next.handle);
  await sessions.detach(2, second.handle);
  await expect(sessions.get(2, second.handle)).rejects.toMatchObject({ code: "notFound" });
  await using restored = await host.attachSession(second.sessionId);
  expect(restored.sessionId).toBe(second.sessionId);
  await reserve();
  await sessions.disconnect(1);
});

it("closes a handle if the client disappears while detach fails", async () => {
  await using host = await openHost({ detached: { maxSessions: 0 } });
  const sessions = makeSessions();
  const { handle, sessionId } = await sessions.open(1, () => host.createSession(options));
  const detached = sessions.detach(1, handle);
  const lost = sessions.disconnect(1);
  await expect(detached).rejects.toMatchObject({ code: "detachLimit" });
  await lost;
  await using reopened = await host.resumeSession(sessionId, options);
  expect(reopened.sessionId).toBe(sessionId);
});

it("retains a reserved session even when disconnect precedes the open response", async () => {
  await using host = await openHost({ detached: { maxSessions: 1 } });
  const sessions = makeSessions();
  const ready = Promise.withResolvers<void>();
  const opening = sessions.open(
    1,
    async (policy) => {
      await ready.promise;
      return host.createSession({ ...options, ...policy });
    },
    "detach",
  );
  const lost = sessions.disconnect(1);
  ready.resolve();
  const { handle, sessionId } = await opening;
  await lost;
  await expect(sessions.get(1, handle)).rejects.toMatchObject({ code: "notFound" });
  await using restored = await host.attachSession(sessionId);
  expect(restored.sessionId).toBe(sessionId);
});
