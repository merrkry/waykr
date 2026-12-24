import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { client, ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type {
  UpdateSessionNotification,
  PromptRequest,
  PromptResponse,
} from "@agentclientprotocol/sdk/experimental/v2";
import { application } from "@waykr/agent/platform";
import { stdio } from "#waykr/acp/stdio.js";

const cwd = process.argv[2]!;
const cli = fileURLToPath(import.meta.resolve("#waykr/cli.js"));
const preload = fileURLToPath(new URL("./acp-provider.js", import.meta.url));
const runtime = process.versions.bun ? "bun" : "node";
const dataDir = join(cwd, "waykr");
const config = join(dataDir, "config.jsonc");
await mkdir(dataDir);
await writeFile(
  config,
  JSON.stringify({ version: 1, model: { provider: "openai", id: "gpt-5.2" } }),
);
await writeFile(join(cwd, "AGENTS.md"), "local-instructions");
const invalid = { code: -32_602 };
const cancelled = { code: -32_800 };

export async function connect(...flags: Array<string>) {
  const remote = flags.includes("--server");
  const child = spawn(
    process.execPath,
    [
      ...(remote ? [] : [runtime === "bun" ? "--preload" : "--import", preload]),
      cli,
      "acp",
      ...flags,
    ],
    {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        OPENAI_API_KEY: remote ? "" : "sk-placeholder",
        XDG_DATA_HOME: remote ? join(cwd, "unused") : cwd,
        XDG_CONFIG_HOME: remote ? join(cwd, "unused") : cwd,
      },
    },
  );
  const exit = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  let lost = false;
  const stream = stdio(child.stdout, child.stdin);
  if (!flags.length) {
    // The SDK client always offers v2. Exercise other versions on the wire.
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    async function request(id: number, method: string, params: object) {
      await writer.write({ jsonrpc: "2.0", id, method, params });
      const { value } = await reader.read();
      assert.ok(value && "id" in value && value.id === id);
      return value;
    }
    const early = await request(101, "session/list", {});
    assert.ok("error" in early && early.error.code === -32_600);
    const older = await request(102, "initialize", { protocolVersion: 1 });
    assert.ok("error" in older && older.error.code === -32_022);
    assert.deepEqual(older.error.data, { requested: 1, supported: [2] });
    const newer = await request(103, "initialize", { protocolVersion: 3 });
    assert.ok("result" in newer);
    assert.deepEqual(newer.result, {
      protocolVersion: 2,
      info: application,
      capabilities: { session: {} },
    });
    writer.releaseLock();
    reader.releaseLock();
  }
  const updates: Array<UpdateSessionNotification> = [];
  let change = Promise.withResolvers<void>();
  const connection = client()
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
      change.resolve();
      change = Promise.withResolvers<void>();
    })
    .connect(stream);
  const { agent } = connection;
  const response = await agent.request("initialize", {
    protocolVersion: 2,
    info: { name: "test", version: "1" },
  });
  assert.equal(response.protocolVersion, 2);
  assert.equal(response.info.name, "waykr");
  assert.deepEqual(response.capabilities?.session, {});
  function history(id: string): Array<SessionUpdate> {
    return updates.flatMap((e) => (e.sessionId === id ? [e.update] : []));
  }
  return {
    async expectDisconnect() {
      lost = true;
      await exit;
      assert.notEqual(child.exitCode, 0);
      assert.match(stderr, /Lost connection to Waykr server/);
      await connection.closed;
    },
    agent,
    history,
    updates,
    prompt(sessionId: string, text: string) {
      return agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    },
    async until(id: string, ready: (items: Array<SessionUpdate>) => boolean) {
      while (!ready(history(id))) {
        await change.promise;
      }
    },
    async wait(id: string, reason: string, after = 0) {
      while (
        !history(id)
          .slice(after)
          .some(
            (e) => SessionUpdate.isStateUpdate(e) && e.state === "idle" && e.stopReason === reason,
          )
      ) {
        await change.promise;
      }
    },
    async [Symbol.asyncDispose]() {
      if (lost) {
        return;
      }
      child.stdin.end();
      await exit;
      assert.equal(child.exitCode, 0, stderr);
      await connection.closed;
    },
  };
}

// A receipt only confirms insertion. Steering can still join the first inference
// until generation starts, so wait for a fresh delta before testing cancellation.
async function blockGeneration(peer: Awaited<ReturnType<typeof connect>>, sessionId: string) {
  const before = peer.history(sessionId).length;
  const receipt = await peer.prompt(sessionId, "block-here");
  await peer.until(sessionId, (items) =>
    items.slice(before).some(SessionUpdate.isAgentMessageChunk),
  );
  return receipt;
}

function backgroundCount(items: Array<SessionUpdate>) {
  const background = items.filter(SessionUpdate.isStateUpdate).at(-1)?.background;
  return Array.isArray(background) ? background.length : undefined;
}

async function tools(peer: Awaited<ReturnType<typeof connect>>) {
  const { agent, history } = peer;
  const { sessionId } = await agent.request("session/new", { cwd });
  function answer() {
    const content = history(sessionId).filter(SessionUpdate.isAgentMessage).at(-1)?.content?.[0];
    assert.ok(content && ContentBlock.isText(content));
    return content.text;
  }
  await peer.prompt(sessionId, "start build");
  const launches = join(cwd, "launches");
  const timeout = AbortSignal.timeout(3000);
  while (!(await readFile(launches, "utf8").catch(() => ""))) {
    await delay(10, undefined, { signal: timeout });
  }
  const request = {
    sessionId,
    idempotencyKey: "steer",
    prompt: [{ type: "text" as const, text: "change plan" }],
  };
  const [receipt, retry] = await Promise.all([
    agent.request("session/prompt", request),
    agent.request("session/prompt", request),
  ]);
  assert.deepEqual(retry, receipt);
  await peer.wait(sessionId, "end_turn");
  const live = history(sessionId);
  const states = live.filter(SessionUpdate.isStateUpdate);
  assert.deepEqual(states[0], { sessionUpdate: "state_update", state: "running", background: [] });
  assert.ok(states.slice(0, -1).every((s) => s.state === "running"));
  const users = live.filter(SessionUpdate.isUserMessage);
  assert.equal(users.length, 2);
  assert.equal(users[1]?.messageId, receipt.messageId);
  const parse: (s: string) => { id: number; status: string; continueWith: string } = JSON.parse;
  const running = parse(answer());
  assert.equal(running.status, "running");
  assert.equal(running.continueWith, "return execution(" + running.id + ").observe()");
  const calls = live.filter(SessionUpdate.isToolCallUpdate).filter((c) => c.name === "exec");
  const script = calls.at(-1)!;
  assert.equal(script.status, "in_progress");
  assert.deepEqual(script.capabilities, { cancel: {} });
  assert.equal(calls[0]?.toolCallId, script.toolCallId);
  const process = live.filter(SessionUpdate.isTerminalUpdate).at(-1)!;
  assert.deepEqual(states.at(-1), {
    sessionUpdate: "state_update",
    state: "idle",
    stopReason: "end_turn",
    background: [
      { type: "tool_call", toolCallId: script.toolCallId },
      { type: "terminal", terminalId: process.terminalId },
    ],
  });
  await writeFile(join(cwd, "release"), "");
  await peer.prompt(sessionId, "reuse " + running.id);
  await peer.wait(sessionId, "end_turn", live.length);
  assert.match(answer(), /"value":42/);
  assert.equal(await readFile(launches, "utf8"), "started\n");
  const after = history(sessionId);
  assert.deepEqual(after.filter(SessionUpdate.isStateUpdate).at(-1)?.background, []);
  const done = after
    .filter(SessionUpdate.isToolCallUpdate)
    .findLast((c) => c.toolCallId === script.toolCallId);
  assert.equal(done?.status, "completed");
  assert.equal(done?.capabilities, null);
  const exited = after.filter(SessionUpdate.isTerminalUpdate).at(-1);
  assert.deepEqual(exited?.exitStatus, { exitCode: 0 });
  assert.equal(Buffer.from(exited?.output?.data ?? "", "base64").toString(), "37");
  const before = after.length;
  await peer.prompt(sessionId, "parallel");
  await peer.wait(sessionId, "end_turn", before);
  // notify() can wake both observers before the notifying script exits.
  await peer.until(
    sessionId,
    (items) =>
      backgroundCount(items) === 2 &&
      items
        .slice(before)
        .filter(SessionUpdate.isToolCallUpdate)
        .some((c) => c.status === "completed" && !c.toolCallId.startsWith("launch:")),
  );
  const batch = history(sessionId).slice(before);
  const updates = batch
    .filter(SessionUpdate.isToolCallUpdate)
    .filter((c) => !c.toolCallId.startsWith("launch:"));
  assert.equal(new Set(updates.map((c) => c.toolCallId)).size, 2);
  assert.equal(updates.filter((c) => c.status === "completed").length, 1);
  const parseNotice: (s: string) => Array<{ output?: string; content?: Array<{ text: string }> }> =
    JSON.parse;
  const notice = parseNotice(answer());
  assert.match(notice[0]?.output ?? "", /"status":"running"/);
  assert.ok(notice[1]?.output);
  assert.match(notice[2]?.content?.[0]?.text ?? "", /peer ready/);
  const toolCallId = updates.find(
    (c) => c.capabilities?.cancel && JSON.stringify(c.content).includes("watching"),
  )?.toolCallId;
  const terminalId = batch
    .filter(SessionUpdate.isTerminalUpdate)
    .find((t) => t.command?.includes("touch waiting"))?.terminalId;
  assert.ok(toolCallId && terminalId);
  const both = [
    { type: "tool_call", toolCallId },
    { type: "terminal", terminalId },
  ];
  assert.deepEqual(batch.filter(SessionUpdate.isStateUpdate).at(-1)?.background, both);
  await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  assert.deepEqual(history(sessionId).filter(SessionUpdate.isStateUpdate).at(-1)?.background, both);
  await assert.rejects(
    agent.request("terminal/cancel", { sessionId, terminalId: toolCallId }),
    invalid,
  );
  await assert.rejects(
    agent.request("tool_call/cancel", { sessionId, toolCallId: terminalId }),
    invalid,
  );
  await agent.request("tool_call/cancel", { sessionId, toolCallId });
  await peer.until(sessionId, (items) => backgroundCount(items) === 1);
  assert.deepEqual(history(sessionId).at(-1), {
    sessionUpdate: "state_update",
    state: "idle",
    background: [{ type: "terminal", terminalId }],
  });
  const cancelledTool = history(sessionId)
    .filter(SessionUpdate.isToolCallUpdate)
    .findLast((c) => c.toolCallId === toolCallId);
  assert.equal(cancelledTool?.status, "cancelled");
  assert.equal(cancelledTool?.capabilities, null);
  await assert.rejects(agent.request("tool_call/cancel", { sessionId, toolCallId }), invalid);
  const replayStart = history(sessionId).length;
  await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  const replayed = history(sessionId)
    .slice(replayStart)
    .filter(SessionUpdate.isToolCallUpdate)
    .filter((item) => item.toolCallId === toolCallId);
  assert.deepEqual(
    replayed.map((item) => item.status),
    ["cancelled"],
  );
  assert.equal(replayed[0]?.capabilities, null);
  await agent.request("terminal/cancel", { sessionId, terminalId });
  await peer.until(sessionId, (items) => backgroundCount(items) === 0);
  assert.ok(history(sessionId).filter(SessionUpdate.isTerminalUpdate).at(-1)?.exitStatus);
  await assert.rejects(agent.request("terminal/cancel", { sessionId, terminalId }), invalid);

  const start = history(sessionId).length;
  await peer.prompt(sessionId, "observe process");
  await peer.until(sessionId, (items) =>
    items
      .slice(start)
      .filter(SessionUpdate.isTerminalUpdate)
      .some((t) => t.output?.data === Buffer.from("ready").toString("base64")),
  );
  const foreground = history(sessionId).slice(start);
  const command = foreground.filter(SessionUpdate.isTerminalUpdate).at(-1)!;
  assert.deepEqual(command.capabilities, { cancel: {} });
  assert.deepEqual(foreground.filter(SessionUpdate.isStateUpdate).at(-1)?.background, []);
  await agent.notify("session/cancel", { sessionId });
  await peer.wait(sessionId, "cancelled", start);
  assert.deepEqual(history(sessionId).at(-1), {
    sessionUpdate: "state_update",
    state: "idle",
    stopReason: "cancelled",
    background: [{ type: "terminal", terminalId: command.terminalId }],
  });
  await agent.request("terminal/cancel", { sessionId, terminalId: command.terminalId });
  await peer.until(sessionId, (items) => backgroundCount(items) === 0);
  await agent.request("session/close", { sessionId });
  await agent.request("session/resume", { sessionId, cwd });
  assert.deepEqual(await agent.request("session/prompt", request), receipt);
  await agent.request("session/close", { sessionId });
}

async function retry(peer: Awaited<ReturnType<typeof connect>>) {
  const { agent, history } = peer;
  using session = await agent.buildSession(cwd).start();
  const { sessionId } = session;
  await session.prompt("retry-tool");
  const text = await session.readTextUntilIdle();
  assert.match(text, /42/);
  assert.doesNotMatch(text, /provisional/);
  const items = history(sessionId);
  const chunk = items.find(SessionUpdate.isAgentMessageChunk);
  assert.ok(chunk);
  assert.deepEqual(items.find(SessionUpdate.isAgentMessage), {
    sessionUpdate: "agent_message",
    messageId: chunk.messageId,
    content: [],
  });

  await session.prompt("cancel-retry");
  await peer.until(sessionId, (events) =>
    events.slice(items.length).some(SessionUpdate.isAgentMessage),
  );
  await agent.notify("session/cancel", { sessionId });
  assert.equal(await session.readTextUntilIdle(), "");
  await peer.wait(sessionId, "cancelled");
  assert.equal(
    history(sessionId).slice(items.length).filter(SessionUpdate.isAgentMessageChunk).length,
    1,
  );
  await agent.request("session/close", { sessionId });
}

export async function first(
  ...flags: Array<string>
): Promise<{ request: PromptRequest; receipt: PromptResponse; live: Array<SessionUpdate> }> {
  await using peer = await connect(...flags);
  const { agent, history } = peer;
  await assert.rejects(
    agent.request("session/new", { cwd, additionalDirectories: [cwd] }),
    invalid,
  );
  await assert.rejects(
    agent.request("session/new", {
      cwd,
      mcpServers: [{ type: "stdio", name: "bad", command: "unused", args: [], env: [] }],
    }),
    invalid,
  );
  const { sessionId: a } = await agent.request("session/new", { cwd });
  const { sessionId: b } = await agent.request("session/new", { cwd });
  assert.notEqual(a, b);
  await assert.rejects(agent.request("session/resume", { sessionId: "missing", cwd }), {
    code: -32_002,
    data: { sessionId: "missing" },
  });
  await assert.rejects(
    agent.request("session/resume", { sessionId: b, cwd, replayFrom: { type: "_cursor" } }),
    invalid,
  );
  await agent.request("session/resume", { sessionId: b, cwd, replayFrom: { type: "start" } });
  assert.deepEqual(history(b), [
    { sessionUpdate: "replay_complete" },
    { sessionUpdate: "state_update", background: [], state: "idle" },
  ]);
  peer.updates.length = 0;
  const list = await agent.request("session/list", { cwd });
  assert.equal(list.sessions.length, 2);
  assert.ok(list.sessions.every((entry) => entry.cwd === cwd && entry.updatedAt));
  await assert.rejects(agent.request("session/list", { cursor: "invalid" }), invalid);
  await assert.rejects(
    agent.request("session/prompt", {
      sessionId: a,
      prompt: [{ type: "image", mimeType: "image/png", data: "YQ==" }],
    }),
    invalid,
  );
  const held = await blockGeneration(peer, a);
  {
    await using other = await connect("--standalone");
    await assert.rejects(
      other.agent.request("session/resume", { sessionId: a, cwd }),
      /already active/,
    );
  }
  await agent.request("session/resume", { sessionId: a, cwd, replayFrom: { type: "start" } });
  assert.deepEqual(history(a).slice(-3), [
    {
      sessionUpdate: "user_message",
      messageId: held.messageId,
      content: [{ type: "text", text: "block-here" }],
    },
    { sessionUpdate: "replay_complete" },
    { sessionUpdate: "state_update", background: [], state: "running" },
  ]);
  const request = {
    sessionId: b,
    idempotencyKey: "key",
    prompt: [{ type: "resource_link" as const, uri: "file:///not-opened", name: "reference" }],
  };
  const receipt = await agent.request("session/prompt", request);
  await peer.wait(b, "end_turn");
  const live = history(b);
  assert.deepEqual(
    live.map((e) => e.sessionUpdate),
    ["user_message", "state_update", "agent_message_chunk", "agent_message", "state_update"],
  );
  assert.ok(SessionUpdate.isUserMessage(live[0]!) && live[0].messageId === receipt.messageId);
  assert.ok(SessionUpdate.isAgentMessage(live[3]!));
  assert.deepEqual(live[3].content, [{ type: "text", text: "found" }]);
  const skipped = assert.rejects(peer.prompt(a, "never-insert"), cancelled);
  await agent.notify("session/cancel", { sessionId: a });
  await peer.prompt(a, "continue-here");
  await skipped;
  await peer.wait(a, "end_turn");
  const states = history(a).filter(SessionUpdate.isStateUpdate);
  assert.deepEqual(states.slice(-3), [
    { sessionUpdate: "state_update", background: [], state: "idle", stopReason: "cancelled" },
    { sessionUpdate: "state_update", background: [], state: "running" },
    { sessionUpdate: "state_update", background: [], state: "idle", stopReason: "end_turn" },
  ]);
  await peer.prompt(a, "fail-here");
  await peer.wait(a, "error");
  assert.doesNotMatch(JSON.stringify(history(a)), /private diagnostic|never-insert/);
  await agent.request("session/close", { sessionId: a });
  await assert.rejects(peer.prompt(a, "closed"), { code: -32_002, data: { sessionId: a } });
  await tools(peer);
  await retry(peer);
  const interrupted = await peer.prompt(b, "block-here");
  assert.notEqual(interrupted.messageId, receipt.messageId);
  return { request, receipt, live };
}

export async function restart(
  { request, receipt, live }: Awaited<ReturnType<typeof first>>,
  ...flags: Array<string>
) {
  await using peer = await connect(...flags, "--config", config, "--data-dir", dataDir);
  const { agent, history } = peer;
  const { sessionId } = request;
  await agent.request("session/resume", { sessionId, cwd });
  assert.deepEqual(history(sessionId), [
    { sessionUpdate: "state_update", background: [], state: "idle" },
  ]);
  peer.updates.length = 0;
  await agent.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } });
  const replay = history(sessionId);
  assert.deepEqual(replay.slice(0, 2), [live[0], live[3]]);
  assert.deepEqual(replay.slice(-2), [
    { sessionUpdate: "replay_complete" },
    { sessionUpdate: "state_update", background: [], state: "idle" },
  ]);
  assert.equal(replay.length, 5);
  assert.deepEqual(await agent.request("session/prompt", request), receipt);
  await blockGeneration(peer, sessionId);
  const skipped = assert.rejects(peer.prompt(sessionId, "dropped"), cancelled);
  await agent.request("session/close", { sessionId });
  assert.deepEqual(history(sessionId).at(-1), {
    sessionUpdate: "state_update",
    background: [],
    state: "idle",
    stopReason: "cancelled",
  });
  await skipped;
}

export { cwd, cli, preload, runtime, config, dataDir };
