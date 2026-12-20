import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { makeChatGPT } from "../../src/auth/chatgpt.js";
import { directScope, issuer, resource } from "../../src/auth/tokens.js";
import { chatGPT } from "../../src/index.js";

const dataDir = process.argv[2];
assert.ok(dataDir);
const pair = await generateKeyPair("RS256");
const jwk = await exportJWK(pair.publicKey);
const other = await generateKeyPair("RS256");
let clientId = "oaiapp_offline";
const subject = "user";
const email = "test@example.com";
const failures = [
  "signature",
  "issuer",
  "audience",
  "expiry",
  "nonce",
  "subject",
  "scope",
  "party",
  "exchange",
] as const;
type Failure = (typeof failures)[number];
let failure: Failure | undefined;
let issued = "";
let expectedNonce = "";
const posts: Array<URLSearchParams> = [];
const auth = makeChatGPT(dataDir, async (url, init) => {
  if (url === issuer + "/.well-known/jwks.json") {
    return Response.json({ keys: [{ ...jwk, kid: "test" }] });
  }
  if (url === issuer + "/.well-known/openid-configuration") {
    return Response.json({ issuer, revocation_endpoint: issuer + "/revoke" });
  }
  if (url === issuer + "/revoke") {
    return new Response(null);
  }
  assert.equal(url, issuer + "/api/accounts/oauth/token");
  assert.equal(init.redirect, "error");
  posts.push(new URLSearchParams(String(init.body)));
  if (failure === "exchange") {
    return Response.json({ error: "invalid_grant", error_description: "secret" }, { status: 400 });
  }
  issued = await new SignJWT({
    email,
    nonce: failure === "nonce" ? "other" : expectedNonce,
    azp: failure === "party" ? "other" : clientId,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setSubject(failure === "subject" ? "other" : subject)
    .setAudience(failure === "audience" ? "other" : clientId)
    .setIssuer(failure === "issuer" ? "https://other.invalid" : issuer)
    .setIssuedAt()
    .setExpirationTime(failure === "expiry" ? 1 : "1h")
    .sign(failure === "signature" ? other.privateKey : pair.privateKey);
  return Response.json({
    access_token: "secret",
    refresh_token: "refresh",
    token_type: "Bearer",
    id_token: issued,
    scope: failure === "scope" ? "openid" : "openid " + directScope,
    expires_in: 3600,
  });
});

const used = new Set<string>();
let hostId: string | undefined;
async function begin(account: number | "new", hint?: string) {
  const opened = Promise.withResolvers<string>();
  const controller = new AbortController();
  const result = auth.login({ account, openBrowser: opened.resolve, signal: controller.signal });
  void result.catch(opened.reject);
  const url = new URL(await opened.promise);
  assert.equal(url.origin, issuer);
  assert.equal(url.pathname, "/api/accounts/authorize");
  const p = url.searchParams;
  assert.equal(p.get("client_id"), account === "new" ? "dynamic_agent_client" : clientId);
  assert.equal(p.get("agent_name_hint"), account === "new" ? "Waykr" : null);
  assert.equal(p.get("id_token_hint"), hint ?? null);
  assert.equal(p.get("resource"), resource);
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.ok(p.get("scope")?.split(" ").includes(directScope));
  hostId ??= p.get("ext_agent_host_id")!;
  assert.match(hostId, /^urn:uuid:/);
  assert.equal(p.get("ext_agent_host_id"), hostId);
  expectedNonce = p.get("nonce")!;
  for (const name of ["state", "nonce", "code_challenge"]) {
    const value = p.get(name);
    assert.ok(value && !used.has(value));
    used.add(value);
  }
  const redirect = p.get("redirect_uri")!;
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  const callback = new URL(redirect);
  callback.searchParams.set("state", p.get("state")!);
  callback.searchParams.set("code", "one-time");
  if (account === "new") {
    callback.searchParams.set("client_id", clientId);
  }
  return { callback, result, controller, redirect, challenge: p.get("code_challenge") };
}

for (const mode of ["missing", "denied", "duplicate", "issuer"]) {
  const { callback, result } = await begin("new");
  if (mode === "missing") {
    callback.searchParams.delete("client_id");
  }
  if (mode === "denied") {
    callback.searchParams.set("error", "access_denied");
  }
  if (mode === "duplicate") {
    callback.searchParams.append("code", "another");
  }
  if (mode === "issuer") {
    callback.searchParams.set("iss", "https://other.invalid");
  }
  const failed = assert.rejects(result, /authorization/);
  assert.equal((await fetch(callback)).status, 400);
  await failed;
}
assert.equal(posts.length, 0);
assert.deepEqual(await auth.accounts(), []);
const initial = await begin("new");
const wrong = new URL(initial.callback);
wrong.searchParams.set("state", "wrong");
wrong.searchParams.set("error", "access_denied");
assert.equal((await fetch(wrong)).status, 400);
assert.equal((await fetch(initial.callback)).status, 200);
const id = await initial.result;
const exchange = posts[0]!;
const verifier = exchange.get("code_verifier")!;
assert.equal(createHash("sha256").update(verifier).digest("base64url"), initial.challenge);
assert.deepEqual(Object.fromEntries(exchange), {
  client_id: clientId,
  grant_type: "authorization_code",
  code: "one-time",
  code_verifier: verifier,
  redirect_uri: initial.redirect,
  resource,
});
const hint = issued;
const expected = [{ id, email, active: true, signedIn: true }];
assert.deepEqual(await chatGPT({ dataDir }).accounts(), expected);

const changed = await begin(id, hint);
changed.callback.searchParams.set("client_id", "different");
const rejected = assert.rejects(changed.result, /authorization/);
assert.equal((await fetch(changed.callback)).status, 400);
await rejected;
assert.equal(posts.length, 1);
for (const problem of failures) {
  failure = problem;
  const attempt = await begin(id, hint);
  const failed = assert.rejects(attempt.result, (error: Error) => {
    assert.match(error.message, /verify|different account|not granted|exchange failed/);
    assert.doesNotMatch(error.message, /secret|one-time|nonce=|id_token_hint|test@example/);
    return true;
  });
  assert.equal((await fetch(attempt.callback)).status, 200);
  await failed;
  assert.deepEqual(await auth.accounts(), expected);
}
failure = undefined;
const cancelled = await begin(id, hint);
cancelled.controller.abort();
await assert.rejects(cancelled.result, { name: "AbortError" });
await assert.rejects(fetch(cancelled.redirect));
await assert.rejects(
  auth.login({
    account: id,
    openBrowser(url) {
      throw new Error(url);
    },
  }),
  { message: "Could not open the browser for ChatGPT sign-in" },
);
assert.equal(await auth.logout(id), "revoked");
const returning = await begin(id);
assert.equal((await fetch(returning.callback)).status, 200);
assert.equal(await returning.result, id);
assert.deepEqual(await auth.accounts(), expected);

// The issuer has already registered a new client when a one-use code expires.
// Keep the original account active until a fresh sign-in validates the new one.
clientId = "oaiapp_another";
failure = "exchange";
const interrupted = await begin("new");
const failedExchange = assert.rejects(interrupted.result, /exchange failed/);
assert.equal((await fetch(interrupted.callback)).status, 200);
await failedExchange;
const accounts = await auth.accounts();
const pending = accounts[1];
assert.ok(pending && !pending.active && !pending.signedIn);
assert.deepEqual(accounts[0], expected[0]);
failure = undefined;
const retry = await begin(pending.id);
assert.equal((await fetch(retry.callback)).status, 200);
assert.equal(await retry.result, pending.id);
assert.deepEqual(await auth.accounts(), [
  { id, email, active: false, signedIn: true },
  { id: pending.id, email, active: true, signedIn: true },
]);
console.log(process.versions.bun ? "bun" : "node");
