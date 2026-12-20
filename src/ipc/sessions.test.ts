import { expect, it } from "@effect/vitest";
import { openHost } from "../index.js";
import type { Agent } from "../index.js";
import { makeSessions } from "./sessions.js";

const options = { model: { provider: "openai", id: "gpt-5.2" } };

it("releases a session that finishes opening after its caller disconnects", async () => {
  await using host = await openHost();
  const sessions = makeSessions();
  const pending = Promise.withResolvers<Agent>();
  const opening = sessions.open(1, pending.promise);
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
  const first = await sessions.open(1, host.createSession(options));
  await expect(sessions.get(2, first.handle)).rejects.toMatchObject({ code: "notFound" });
  await expect(sessions.close(2, first.handle)).rejects.toMatchObject({ code: "notFound" });
  await sessions.close(1, first.handle);
  const next = await sessions.open(1, host.resumeSession(first.sessionId, options));
  await expect(sessions.close(1, first.handle)).rejects.toMatchObject({ code: "notFound" });
  expect((await sessions.get(1, next.handle)).sessionId).toBe(first.sessionId);
  await sessions.disconnect(1);
});
