import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentText,
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openLocalHost } from "#agent/host.js";
import { SessionError } from "@waykr/client/contract";

const root = await mkdtemp(join(tmpdir(), "waykr-stress-"));

try {
  const faux = fauxProvider({
    models: [{ id: "tight", contextWindow: 16_384, input: ["text"] }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel("tight")!;

  await using host = await openLocalHost(
    {
      dataDir: root,
      hostLimits: {
        maxRunning: 4,
        historyBytes: 512 * 1024,
        resultBytes: 512 * 1024,
      },
    },
    models,
  );
  const clean = host.resourceUsage();

  const agent = await host.createSession({
    cwd: root,
    model: { provider: model.provider, id: model.id },
    limits: {
      maxRunning: 4,
      maxResultBytes: 256 * 1024,
      resultBytes: 512 * 1024,
      historyBytes: 512 * 1024,
      reservedSlotTimeoutMs: 2000,
    },
  });

  type Step =
    | AssistantMessage
    | ((ctx: Context, opts?: SimpleStreamOptions) => AssistantMessage | Promise<AssistantMessage>);
  let compactions = 0;
  function respondWith(steps: Array<Step>) {
    let cursor = 0;
    const next = (ctx: Context, opts?: SimpleStreamOptions) => {
      const first = ctx.messages[0];
      if (
        first?.role === "system" &&
        typeof first.content === "string" &&
        first.content.includes("Write a concise working summary")
      ) {
        compactions++;
        return reply(`Summary #${compactions} preserving NEVER_DROP_THIS_RULE [2].`);
      }
      const step = steps[cursor++];
      assert.ok(step, "Unexpected extra conversation request");
      return typeof step === "function" ? step(ctx, opts) : step;
    };
    faux.setResponses(Array.from({ length: steps.length + 6 }, () => next));
  }

  // 1. Seed a constraint that will later be compacted and recovered via events_fts.
  respondWith([reply("Constraint noted: NEVER_DROP_THIS_RULE.")]);
  assert.equal(
    (await agent.run("Remember constraint NEVER_DROP_THIS_RULE. " + "a".repeat(16_000))).reason,
    "completed",
  );

  // 2. Repeated multi-tool cycles under tight slot, output, result and context budgets:
  //    produce binary/text child results, saturate all normal slots with nested blockers,
  //    wake via notify, recover via reserved slot, and trigger automatic compactions.
  for (let cycle = 0; cycle < 2; cycle++) {
    const label = `cycle-${cycle}`;
    respondWith([
      reply(
        [
          fauxToolCall("exec", {
            label: `${label}-parent`,
            waitMs: 5000,
            code: `
              const [shell, worker] = await Promise.all([
                bash("printf 'chunk-${cycle}'"),
                spawn({ runtime: "quickjs", code: "return new Uint8Array(64 * 1024).fill(${cycle + 1})" }),
              ]);
              const data = await worker.result();
              const out = await shell.output.text();
              await shell.result();
              await Promise.all([shell.release(), worker.release()]);
              const blockers = await Promise.all([
                bash("sleep 30", { label: "${label}-blocker-0" }),
                bash("sleep 30", { label: "${label}-blocker-1" }),
                bash("sleep 30", { label: "${label}-blocker-2" }),
              ]);
              notify("cycle ${cycle} saturated");
              await Promise.all(blockers.map((b) => b.outcome()));
              return { out, size: data.byteLength, pad: "${"x".repeat(6000)}" };
            `,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      () => {
        // Parent + 3 blockers occupy all 4 normal slots when the notification wakes the model.
        assert.equal(host.resourceUsage().running, 4);
        return reply(
          fauxToolCall("exec", {
            useReservedSlot: true,
            waitMs: 5000,
            code: `
              for (let i = 0; i < 3; i++) {
                const blocker = await lookup(\`${label}-blocker-\${i}\`);
                await blocker.cancel();
                await blocker.outcome();
                await blocker.release();
              }
              const parent = await lookup("${label}-parent");
              await parent.outcome();
              await parent.release();
              return "cleaned";
            `,
          }),
          { stopReason: "toolUse" },
        );
      },
      reply(`Cycle ${cycle} complete. ` + "y".repeat(10_000)),
    ]);
    const outcome = await agent.run(`Run stress cycle ${cycle}`);
    assert.equal(outcome.reason, "completed", JSON.stringify(outcome));
    assert.equal(host.resourceUsage().running, 0);
    assert.equal(host.resourceUsage().reservedSlotInUse, false);
  }

  // 3. Verify multiple compactions occurred and original constraint recovers via FTS5.
  respondWith([
    reply(
      fauxToolCall("exec", {
        waitMs: 5000,
        code: `
          const rows = await history.query(
            "SELECT session_id, sequence FROM events_fts WHERE events_fts MATCH ?",
            ["NEVER_DROP_THIS_RULE"]
          );
          return rows.length;
        `,
      }),
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      const tool = ctx.messages.findLast((m) => m.role === "toolResult");
      assert.ok(tool);
      assert.match(contentText(tool.content), /"value":[1-9]/);
      return reply("recovered from FTS");
    },
  ]);
  const compacted = await agent.run("Verify constraint after compaction " + "z".repeat(20_000));
  assert.equal(compacted.reason, "completed");
  assert.ok(compactions >= 2, `Expected at least 2 compactions, saw ${compactions}`);

  // 4. Export session snapshot and verify completeness.
  const exported = await host.exportSession(agent.sessionId);
  assert.equal(exported.version, 1);
  assert.equal(exported.session.id, agent.sessionId);
  assert.equal(exported.session.cwd, root);
  assert.ok(exported.events.length >= 8);
  assert.equal(exported.runs.length, 4);
  assert.ok(exported.requests.length >= 6);
  assert.ok(exported.events.some((e) => e.role === "compaction"));

  // 5. Fork the session, reject deleting the active parent, then delete parent
  //    and confirm the surviving fork works independently and FTS cleans up parent rows.
  const fork = await host.forkSession(agent.sessionId, {
    model: { provider: model.provider, id: model.id },
  });
  const parentId = agent.sessionId;
  await assert.rejects(
    host.deleteSession(parentId),
    (error: unknown) => error instanceof SessionError && error.code === "busy",
  );
  await agent.close();
  await host.deleteSession(parentId);
  await assert.rejects(
    host.exportSession(parentId),
    (error: unknown) => error instanceof SessionError && error.code === "notFound",
  );
  const remaining = await host.listSessions({ cwd: root });
  assert.deepEqual(
    remaining.sessions.map((s) => s.sessionId),
    [fork.sessionId],
  );
  const forkExport = await host.exportSession(fork.sessionId);
  assert.equal(forkExport.session.forkedFrom, null);
  assert.equal(forkExport.session.forkSequence, null);

  // Surviving fork still runs and sees only its own FTS rows (parent rows removed).
  faux.setResponses([
    reply(
      fauxToolCall("exec", {
        waitMs: 5000,
        code: `
          const rows = await history.query(
            "SELECT DISTINCT session_id FROM events_fts WHERE events_fts MATCH ?",
            ["NEVER_DROP_THIS_RULE"]
          );
          return rows.map(r => r.session_id);
        `,
      }),
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      const tool = ctx.messages.findLast((m) => m.role === "toolResult");
      assert.ok(tool);
      assert.ok(contentText(tool.content).includes(fork.sessionId));
      assert.ok(!contentText(tool.content).includes(parentId));
      return reply("fork survived parent deletion");
    },
  ]);
  const forkRun = await fork.run("confirm fork independence");
  assert.equal(forkRun.reason, "completed");
  await fork.close();

  // After closing all sessions, every shared resource budget returns to zero.
  assert.deepEqual(host.resourceUsage(), clean);
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log(process.versions.bun ? "bun" : "node");
