import assert from "node:assert/strict";
import {
  contentText,
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Context, Models } from "@earendil-works/pi-ai";
import { openLocalHost } from "#agent/host.js";
import { SessionError } from "@waykr/client/contract";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const root = await mkdtemp(join(tmpdir(), "waykr-handoff-"));

try {
  const faux = fauxProvider({
    models: [
      { id: "vision-a", input: ["text", "image"] },
      { id: "vision-b", input: ["text", "image"] },
      { id: "text-only", input: ["text"] },
    ],
  });
  const baseModels = createModels();
  baseModels.setProvider(faux.provider);
  const recorded: Array<{ model: string; context: Context }> = [];
  const models: Pick<Models, "getModel" | "streamSimple"> = {
    getModel: (provider, id) => baseModels.getModel(provider, id),
    streamSimple: (model, context, options) => {
      recorded.push({ model: model.id, context });
      return baseModels.streamSimple(model, context, options);
    },
  };
  const visionA = faux.getModel("vision-a")!;
  const visionB = faux.getModel("vision-b")!;
  const textOnly = faux.getModel("text-only")!;

  await using host = await openLocalHost({ dataDir: root }, models);
  const agent = await host.createSession({
    cwd: root,
    model: { provider: visionA.provider, id: visionA.id },
  });

  // 1. Start a live interactive command and partially read its output.
  let cmdId = 0;
  faux.setResponses([
    reply(
      fauxToolCall("exec", {
        code: `
          const p = await connect("printf 'part-one\\n'; read x; printf 'part-two\\n'", { label: "worker" });
          const r = p.stdout.reader();
          const first = await r.readLine();
          return { id: p.id, first };
        `,
        waitMs: 5000,
      }),
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      const tool = ctx.messages.findLast((m) => m.role === "toolResult");
      assert.ok(tool);
      const line = contentText(tool.content).split("\n").at(-1)!;
      const parse: (text: string) => { result: { value: { id: number; first: string } } } =
        JSON.parse;
      const parsed = parse(line).result.value;
      cmdId = parsed.id;
      assert.equal(parsed.first, "part-one\n");
      return reply("started worker");
    },
  ]);
  assert.equal((await agent.run("start worker")).reason, "completed");
  assert.ok(cmdId > 0);

  // 2. Compatible model switch reuses conversation context AND the live supervisor.
  const switched = await agent.switchModel({
    model: { provider: visionB.provider, id: visionB.id },
  });
  assert.deepEqual(switched, { mode: "switched", supervisorTransferred: true });

  // Return an image on vision-b so the conversation now contains media.
  faux.setResponses([
    reply(
      fauxToolCall("exec", {
        code: `return { seen: (await lookup("worker")).id, pic: image(Uint8Array.from(atob(${JSON.stringify(png)}), c => c.charCodeAt(0))) }`,
        waitMs: 5000,
      }),
      { stopReason: "toolUse" },
    ),
    reply("viewed image"),
  ]);
  assert.equal((await agent.run("inspect worker and image")).reason, "completed");
  assert.equal(recorded.at(-2)?.model, "vision-b");
  assert.ok(
    recorded.at(-2)?.context.messages.some((m) => contentText(m.content).includes("start worker")),
  );

  // 3. Switching to a text-only model fails without explicit handoff; state stays intact.
  await assert.rejects(
    agent.switchModel({ model: { provider: textOnly.provider, id: textOnly.id } }),
    (error: unknown) => error instanceof SessionError && error.code === "incompatibleModel",
  );

  // 4. Explicit handoff with supervisor transfer keeps the live command and partial output!
  const handoff = await agent.switchModel({
    model: { provider: textOnly.provider, id: textOnly.id },
    handoff: true,
    preserveSupervisor: true,
  });
  assert.equal(handoff.mode, "handoff");
  assert.equal(handoff.supervisorTransferred, true);
  assert.ok(handoff.throughSequence && handoff.throughSequence > 0);

  faux.setResponses([
    reply(
      fauxToolCall("exec", {
        code: `
          const p = await lookup("worker");
          await p.stdin.end("go\\n");
          await p.result();
          return await p.stdout.text();
        `,
        waitMs: 5000,
      }),
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      const tool = ctx.messages.findLast((m) => m.role === "toolResult");
      assert.ok(tool);
      assert.match(contentText(tool.content), /part-one\\npart-two\\n/);
      return reply("finished after handoff");
    },
  ]);
  const afterHandoff = await agent.run("finish worker");
  assert.equal(afterHandoff.reason, "completed");
  const handoffReq = recorded.at(-2)!;
  assert.equal(handoffReq.model, "text-only");
  // No incompatible image blocks or pre-handoff turns were replayed into the new context.
  assert.ok(
    handoffReq.context.messages.every(
      (m) => !Array.isArray(m.content) || m.content.every((b) => b.type !== "image"),
    ),
  );
  const noticeMsg = handoffReq.context.messages[1];
  assert.ok(noticeMsg && contentText(noticeMsg.content).includes(agent.sessionId));
  assert.match(contentText(noticeMsg.content), /control the original execution supervisor/i);

  // 5. Explicit handoff without supervisor transfer starts a fresh supervisor with disjoint IDs.
  const reset = await agent.switchModel({
    model: { provider: textOnly.provider, id: textOnly.id },
    handoff: true,
    preserveSupervisor: false,
    reason: "fresh environment",
  });
  assert.equal(reset.mode, "handoff");
  assert.equal(reset.supervisorTransferred, false);
  faux.setResponses([
    reply(
      fauxToolCall("exec", {
        code: `
          const oldErr = await execution(${cmdId}).status().then(() => "found", e => e.name);
          const prev = await history.query("SELECT count(*) AS n FROM events WHERE session_id = ? AND sequence <= ?", [(await history.schema()).sessionId, ${handoff.throughSequence}]);
          return { oldErr, prevCount: prev[0].n };
        `,
        waitMs: 5000,
      }),
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      const tool = ctx.messages.findLast((m) => m.role === "toolResult");
      assert.ok(tool);
      assert.match(contentText(tool.content), /UnknownExecution/);
      return reply("fresh supervisor verified");
    },
  ]);
  assert.equal((await agent.run("check fresh supervisor")).reason, "completed");
  const freshNotice = recorded.at(-2)!.context.messages[1];
  assert.ok(freshNotice);
  assert.match(contentText(freshNotice.content), /fresh execution supervisor/i);
  assert.match(contentText(freshNotice.content), /fresh environment/);

  const sessionId = agent.sessionId;
  await agent.close();

  // 6. Reopening the session respects the recorded handoff boundary (no pre-handoff images).
  await using reopened = await host.resumeSession(sessionId, {
    model: { provider: textOnly.provider, id: textOnly.id },
  });
  faux.setResponses([reply("reopened cleanly")]);
  assert.equal((await reopened.run("after reopen")).reason, "completed");
  const reopenedReq = recorded.at(-1)!;
  assert.ok(
    reopenedReq.context.messages.every(
      (m) => !Array.isArray(m.content) || m.content.every((b) => b.type !== "image"),
    ),
  );
  assert.match(contentText(reopenedReq.context.messages[1]!.content), /Waykr session handoff/);
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log(process.versions.bun ? "bun" : "node");
