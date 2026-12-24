import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeChatGPT } from "#agent/auth/chatgpt.js";
import { connectChatGPTPlan } from "#agent/auth/plan.js";
import { openCredentials } from "#agent/auth/store.js";
import { directScope, issuer, resource } from "#agent/auth/tokens.js";
import type { Http } from "#agent/auth/tokens.js";
import { openLocalHost } from "#agent/host.js";
import { pixel, plot, response } from "./response.js";
import { openHost } from "waykr";
import { builtInModels } from "#agent/providers.js";

function stream(...events: Array<object>) {
  return new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
let messageId = 0;
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_" + ++messageId,
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text }],
  };
  return stream(
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed" } },
  );
}

const dataDir = process.argv[2]!;
const configPath = join(dataDir, "config.jsonc");
const model = { provider: "openai", id: "gpt-5.2" };
const auth = { type: "chatgpt" } as const;
await writeFile(configPath, JSON.stringify({ version: 1, auth, model }));
process.env.OPENAI_API_KEY = "sk-unrelated";
process.env.OPENAI_PROJECT_ID = "unrelated";
const requests: Array<{ bearer: string | null; body: object }> = [];
const catalogs: Array<string | null> = [];
const replies: Array<Response> = [];
let refreshed = 0;
const http: Http = async (url, init) => {
  assert.equal(init.redirect, "error");
  const headers = new Headers(init.headers);
  const bearer = headers.get("Authorization");
  if (url === issuer + "/api/accounts/oauth/token") {
    refreshed++;
    return Response.json({
      token_type: "Bearer",
      access_token: "rotated",
      refresh_token: "next",
      expires_in: 3600,
    });
  }
  assert.match(headers.get("user-agent")!, /^waykr\//);
  if (url === resource + "/models") {
    assert.equal(init.method, "GET");
    catalogs.push(bearer);
    return Response.json({
      models: [
        { slug: "gpt-5.2", display_name: "GPT 5.2", visibility: "list", extra: true },
        { visibility: "hide" },
        { slug: "gpt-4.1", display_name: "GPT 4.1", visibility: "list" },
      ],
    });
  }
  assert.equal(url, resource + "/responses");
  assert.equal(init.method, "POST");
  assert.equal(headers.has("openai-project"), false);
  const body: unknown = JSON.parse(String(init.body));
  assert.ok(body && typeof body === "object");
  requests.push({ bearer, body });
  return replies.shift() ?? answer("ok");
};

const client = makeChatGPT(dataDir, http);
const models = builtInModels();
await using host = await openLocalHost({ configPath, dataDir }, models, http);
await using ephemeral = await openHost();
await assert.rejects(ephemeral.createSession({ model, auth }), /data directory/);
await assert.rejects(host.createSession(), /Sign in/);
await assert.rejects(client.models(), /Sign in/);
await assert.rejects(
  host.createSession({ model: { provider: "opencode-go", id: "deepseek-v4.1-flash" } }),
  /OpenAI Responses/,
);
for (const inference of [{ apiKey: "sk-unrelated" }, { fetch }, { temperature: 1 }]) {
  await assert.rejects(host.createSession({ inference }), /does not accept/);
}
using store = await openCredentials(dataDir);
const one = store.register("client-one");
const two = store.register("client-two");
const tokens = {
  access: "first",
  refresh: "refresh",
  idToken: "hint",
  expiresAt: Date.now() + 3_600_000,
  scopes: [directScope],
};
await store.withAccount(one, async (a) => a.signIn({ subject: "one" }, tokens));
const original = await host.createSession();
await store.withAccount(two, async (a) =>
  a.signIn({ subject: "two" }, { ...tokens, access: "second" }),
);
assert.deepEqual(await client.models(), [
  { id: "gpt-5.2", name: "GPT 5.2" },
  { id: "gpt-4.1", name: "GPT 4.1" },
]);
await client.models(one);
assert.deepEqual(catalogs, ["Bearer second", "Bearer first"]);
const denied = makeChatGPT(dataDir, async () =>
  Response.json({ detail: "private" }, { status: 403 }),
);
await assert.rejects(denied.models(), { message: "Could not load ChatGPT models (HTTP 403)" });
const missing = makeChatGPT(dataDir, async () =>
  Response.json({ models: [{ visibility: "list" }] }),
);
await assert.rejects(missing.models(), /Invalid ChatGPT model entry/);
const plan = await connectChatGPTPlan(dataDir, two, http);
const transport = await plan.transport();
await assert.rejects(
  transport("https://example.invalid/responses", { method: "POST" }),
  /destination/,
);
await assert.rejects(transport(resource + "/responses", { method: "GET" }), /destination/);
assert.equal(requests.length, 0);

const first = await original.run("hello");
assert.equal(first.reason, "completed", JSON.stringify(first));
assert.equal(first.text, "ok");
await store.withAccount(one, async (a) => a.rotate({ ...tokens, expiresAt: 0 }));
replies.push(
  Response.json({ error: { message: "prompt is too long" } }, { status: 400 }),
  answer("summary"),
  answer("again"),
);
const retry = await original.run("trigger compaction");
assert.equal(retry.reason, "completed", JSON.stringify(retry));
assert.equal(retry.text, "again");
assert.equal(retry.compactions, 1);
assert.equal(refreshed, 1);
assert.deepEqual(
  requests.map((r) => r.bearer),
  ["Bearer first", "Bearer rotated", "Bearer rotated", "Bearer rotated"],
);
await using peer = await host.createSession({ model: { provider: "openai", id: "gpt-4.1" } });
assert.equal((await peer.run("other")).reason, "completed");
assert.equal(requests.at(-1)?.bearer, "Bearer second");

for (const [i, { body }] of requests.entries()) {
  assert.ok("store" in body && "stream" in body && "input" in body);
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.ok(Array.isArray(body.input));
  assert.doesNotMatch(JSON.stringify(body.input), /"role":"system"/);
  assert.match(JSON.stringify(body.input), /"role":"developer"/);
  if (i !== 2) {
    assert.match(JSON.stringify(body.input), /"type":"additional_tools"/);
  }
  for (const key of [
    "tools",
    "temperature",
    "max_output_tokens",
    "prompt_cache_retention",
    "previous_response_id",
    "conversation",
  ]) {
    assert.ok(!(key in body), key);
  }
}
await store.withAccount(one, async (a) => a.clear());
const loggedOut = await original.run("stop");
assert.equal(loggedOut.reason, "provider_error");
assert.match(loggedOut.error, /Sign in/);
assert.equal(requests.length, 5);
await original.close();
await assert.rejects(
  host.resumeSession(first.sessionId, { auth: { type: "chatgpt", account: one } }),
  /Sign in/,
);
await using reopened = await host.resumeSession(first.sessionId);
replies.push(
  stream({
    type: "response.failed",
    response: {
      status: "failed",
      error: { code: "subscription_sharing_usage_limit_exceeded", message: "quota" },
    },
  }),
);
const quota = await reopened.run("new account");
assert.equal(quota.reason, "provider_error");
assert.match(quota.error, /subscription_sharing_usage_limit_exceeded/);
assert.equal(requests.at(-1)?.bearer, "Bearer second");
replies.push(stream({ type: "response.created", response: { id: "cut" } }));
const recovered = await reopened.run("interrupted");
assert.equal(recovered.reason, "completed");
assert.equal(recovered.retries, 1);
assert.deepEqual(requests.at(-2), requests.at(-1));
const longSummary = "x".repeat(40_000);
replies.push(
  Response.json({ error: { message: "prompt is too long" } }, { status: 400 }),
  answer(longSummary),
  answer("continued"),
);
const continued = await peer.run("long summary");
assert.equal(continued.reason, "completed");
assert.equal(continued.text, "continued");
assert.equal(continued.compactions, 1);
assert.ok(JSON.stringify(requests.at(-1)!.body).includes(longSummary));

replies.push(Response.json({ detail: "denied" }, { status: 401 }));
const rejected = await reopened.run("access denied");
assert.equal(rejected.reason, "provider_error");
assert.deepEqual(
  (await reopened.getRequests(rejected.runId)).map((r) => r.lastHttpStatus),
  [401],
);
// The ChatGPT plan uses a different Responses encoding from an API key.
const terra = { provider: "openai", id: "gpt-6.1-terra" };
await using vision = await host.createSession({ model: terra });
replies.push(response(`// @exec: {"label":"plot","waitMs":3000}\n${plot}`), answer("plotted"));
const plotted = await vision.run("plot");
assert.equal(plotted.reason, "completed", JSON.stringify(plotted));
assert.equal(plotted.text, "plotted");
const sent = requests.at(-1)!;
assert.equal(sent.bearer, "Bearer second");
const encoded = JSON.stringify(sent.body);
assert.match(encoded, /small plot/);
assert.match(encoded, /"type":"custom_tool_call_output"/);
assert.match(encoded, /"type":"input_image"/);
assert.equal(encoded.split(pixel).length - 1, 1);
assert.ok(encoded.includes("data:image/png;base64," + pixel));

// Restoring the conversation must preserve the visible Responses items, including
// the IDs and phases of assistant messages sent with the original tool results.
assert.equal((await vision.run("describe the plot")).reason, "completed");
const live = requests.at(-1)!.body;
assert.ok("input" in live && Array.isArray(live.input));
assert.match(JSON.stringify(live.input), /"phase":"final_answer"/);
await vision.close();
await using restored = await host.resumeSession(plotted.sessionId, { model: terra });
assert.equal((await restored.run("continue")).reason, "completed");
const replay = requests.at(-1)!.body;
assert.ok("input" in replay && Array.isArray(replay.input));
assert.deepEqual(replay.input.slice(0, live.input.length), live.input);

const before = requests.length;
const explicit = await host.createSession({
  auth: { type: "api-key" },
  inference: {
    apiKey: "sk-explicit",
    fetch: async (_, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer sk-explicit");
      return answer("explicit key");
    },
  },
});
const keyed = await explicit.run("separate billing");
assert.equal(keyed.reason, "completed");
assert.equal(keyed.text, "explicit key");
assert.equal(requests.length, before);
await explicit.close();
console.log(process.versions.bun ? "bun" : "node");
