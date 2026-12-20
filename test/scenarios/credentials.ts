import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openCredentials } from "../../src/auth/store.js";
import {
  accessToken,
  directScope,
  exchange,
  issuer,
  resource,
  signOut,
} from "../../src/auth/tokens.js";
import type { Http } from "../../src/auth/tokens.js";

const expired = {
  access: "old-access",
  refresh: "old-refresh",
  idToken: "identity",
  expiresAt: 0,
  scopes: [directScope],
};
const identity = { subject: "one", email: "test@example.com" };
const grant = {
  access_token: "new-access",
  refresh_token: "new-refresh",
  expires_in: 3600,
  token_type: "Bearer",
};
const noNetwork: Http = async () => {
  throw new Error("unexpected network request");
};

async function holder(dir: string, id: number) {
  using db = await openCredentials(dir);
  await db.withAccount(id, async (account) =>
    accessToken(account, async (url, init) => {
      assert.equal(url, issuer + "/api/accounts/oauth/token");
      assert.equal(init.redirect, "error");
      assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init.body))), {
        grant_type: "refresh_token",
        client_id: "client-one",
        refresh_token: expired.refresh,
        resource,
      });
      console.log("refresh");
      await once(process.stdin, "data");
      process.stdin.pause();
      return Response.json(grant);
    }),
  );
}

async function scenario(root: string) {
  const dir = join(root, "data");
  const folder = join(dir, "credentials");
  const file = join(folder, "chatgpt.db");
  using store = await openCredentials(dir);
  assert.match(store.hostId, /^urn:uuid:/);
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.throws(() => store.register("dynamic_agent_client"), /issued/);
  const a = store.register("client-one");
  const b = store.register("client-two");
  assert.throws(() => store.register("client-two"), /already/);
  assert.deepEqual(
    store.accounts().map((x) => x.signedIn),
    [false, false],
  );
  await store.withAccount(a, async (account) => account.signIn(identity, expired));
  await store.withAccount(b, async (account) =>
    account.signIn({ ...identity, subject: "two" }, expired),
  );
  await assert.rejects(
    store.withAccount(a, async (account) =>
      account.signIn({ ...identity, subject: "wrong" }, expired),
    ),
    /different account/,
  );
  assert.deepEqual(store.accounts(), [
    { id: a, email: identity.email, active: false, signedIn: true },
    { id: b, email: identity.email, active: true, signedIn: true },
  ]);

  // A failed activation must also roll back the credential replacement.
  {
    using db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER reject_active BEFORE UPDATE ON installation BEGIN SELECT raise(ABORT,'rollback'); END",
    );
    await assert.rejects(
      store.withAccount(a, async (account) =>
        account.signIn(identity, { ...expired, refresh: "discard" }),
      ),
      /rollback/,
    );
    db.exec("DROP TRIGGER reject_active");
    await store.withAccount(a, async (account) => {
      assert.deepEqual(account.record.tokens, expired);
    });
    assert.equal(store.accounts()[1]?.active, true);
  }
  const child = spawn(
    process.versions.bun ? "node" : "bun",
    [import.meta.filename, dir, String(a)],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const exit = once(child, "exit");
  try {
    const ready = await Promise.race([once(child.stdout, "data"), exit]);
    assert.equal(String(ready[0]).trim(), "refresh");
    const shared = store.withAccount(a, (account) => accessToken(account, noNetwork));
    const controller = new AbortController();
    const waiting = assert.rejects(
      store.withAccount(a, async () => assert.fail(), controller.signal),
      { name: "AbortError" },
    );
    controller.abort();
    await waiting;
    await store.withAccount(b, async (account) => {
      assert.equal(account.record.tokens?.refresh, expired.refresh);
    });
    child.stdin.end("continue");
    assert.equal(await shared, grant.access_token);
    assert.equal((await exit)[0], 0);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await exit;
  }
  using reopened = await openCredentials(dir);
  assert.equal(reopened.hostId, store.hostId);
  let attempts = 0;
  const revoke: Http = async (url, init) => {
    assert.equal(init.redirect, "error");
    if (url.endsWith("openid-configuration")) {
      return Response.json({ issuer, revocation_endpoint: issuer + "/revoke" });
    }
    assert.equal(url, issuer + "/revoke");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init.body))), {
      token: grant.refresh_token,
      token_type_hint: "refresh_token",
      client_id: "client-one",
    });
    return new Response(null, { status: ++attempts === 1 ? 503 : 200 });
  };
  assert.equal(await reopened.withAccount(a, (account) => signOut(account, revoke)), "revoked");
  assert.equal(attempts, 2);
  await store.withAccount(a, async (account) => {
    assert.equal(account.record.clientId, "client-one");
    assert.equal(account.record.subject, "one");
    assert.equal(account.record.tokens, null);
    assert.equal(await signOut(account, noNetwork), "signed-out");
    await assert.rejects(accessToken(account, noNetwork), /Sign in/);
  });
  await store.withAccount(b, async (account) => {
    await assert.rejects(
      accessToken(account, async () =>
        Response.json({ error: "temporary", message: "private-value" }, { status: 503 }),
      ),
      (error: Error) => {
        assert.doesNotMatch(error.message, /private-value|old-refresh/);
        return true;
      },
    );
  });
  await reopened.withAccount(b, async (account) => {
    assert.deepEqual(account.record.tokens, expired);
    await assert.rejects(
      accessToken(account, async () =>
        Response.json({ error: { code: "refresh_token_reused" } }, { status: 400 }),
      ),
      /Sign in again/,
    );
  });
  assert.equal(store.accounts()[1]?.signedIn, false);

  await store.withAccount(a, async (account) => {
    const tokens = await exchange(
      async () => Response.json({ ...grant, scope: "openid", id_token: "validated-elsewhere" }),
      account,
      { code: "code", verifier: "verifier", redirectUri: "http://127.0.0.1:1234/auth/callback" },
    );
    account.signIn(identity, tokens);
  });
  await store.withAccount(a, async (account) => {
    await assert.rejects(accessToken(account, noNetwork), /not granted/);
    const calls: Array<string> = [];
    const result = await signOut(account, async (url) => {
      calls.push(url);
      return Response.json({ issuer, revocation_endpoint: "https://other.invalid/revoke" });
    });
    assert.equal(result, "unconfirmed");
    assert.equal(account.record.tokens, null);
    assert.deepEqual(calls, [issuer + "/.well-known/openid-configuration"]);
  });
  assert.equal(store.accounts()[0]?.signedIn, false);
  const isolated = join(root, "isolated");
  using other = await openCredentials(isolated);
  assert.notEqual(store.hostId, other.hostId);
  assert.deepEqual(other.accounts(), []);
  const unsafe = join(root, "unsafe");
  await mkdir(unsafe);
  await symlink(folder, join(unsafe, "credentials"));
  await assert.rejects(openCredentials(unsafe), /private/);
  await chmod(file, 0o644);
  await assert.rejects(openCredentials(dir), /private/);
  await chmod(file, 0o600);
}
const root = process.argv[2];
assert.ok(root);
if (process.argv[3]) {
  await holder(root, Number(process.argv[3]));
} else {
  await scenario(root);
  console.log(process.versions.bun ? "bun" : "node");
}
