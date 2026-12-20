import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openCredentials } from "../../src/auth/store.js";
import { issuer } from "../../src/auth/tokens.js";

async function browser(address: string) {
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/auth\/start\/[\w-]+$/);
  const redirect = await fetch(address, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(address, { redirect: "manual" })).status, 400);
  const url = new URL(redirect.headers.get("location")!);
  assert.equal(url.origin, issuer);
  const params = url.searchParams;
  assert.equal(params.get("client_id"), process.env.EXPECT_CLIENT);
  assert.equal(params.has("id_token_hint"), false);
  const callback = new URL(params.get("redirect_uri")!);
  assert.equal(callback.origin, new URL(address).origin);
  callback.searchParams.set("state", params.get("state")!);
  callback.searchParams.set("error", "access_denied");
  await fetch(callback);
}

function scenario(root: string) {
  const cli = fileURLToPath(new URL("../../src/cli.js", import.meta.url));
  return (args: Array<string>, code = 0, expectedClient?: string) => {
    const child = spawnSync(process.execPath, [cli, "auth", ...args], {
      encoding: "utf8",
      cwd: root,
      timeout: 5000,
      env: {
        ...process.env,
        PATH: root,
        XDG_DATA_HOME: root,
        RUNTIME: process.execPath,
        SCENARIO: import.meta.filename,
        EXPECT_CLIENT: expectedClient,
      },
    });
    assert.ifError(child.error);
    const output = child.stdout + child.stderr;
    assert.doesNotMatch(output, /http:|https:|secret|access_denied/);
    assert.equal(child.status, code, output);
    return output;
  };
}

const root = process.argv[2]!;
if (root === "browser") {
  await browser(process.argv[3]!);
} else {
  const run = scenario(root);
  assert.match(run(["status"]), /No ChatGPT accounts/);
  const path = join(root, "waykr");
  using store = await openCredentials(path);
  const first = store.register("client-secret-one");
  const second = store.register("client-secret-two");
  assert.match(run(["logout"], 1), /Choose an account/);
  await store.withAccount(second, async (account) =>
    account.signIn(
      { subject: "user", email: "a\n@example.com" },
      {
        access: "access-secret",
        refresh: "refresh-secret",
        idToken: "id-secret",
        expiresAt: 123,
        scopes: [],
      },
    ),
  );
  assert.match(run(["status"]), /#1 \(signed out\)\n#2 a@example.com \(signed in\) \[selected\]/);
  assert.match(run(["status", "--data-dir", "other"]), /No ChatGPT accounts/);
  assert.match(run(["logout", "--account", String(first)]), /#1 is signed out/);
  assert.match(run(["login", "--new", "--account", "1"], 1), /either --account or --new/);
  if (process.platform !== "win32") {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    await writeFile(join(root, opener), '#!/bin/sh\nexec "$RUNTIME" "$SCENARIO" browser "$@"\n', {
      mode: 0o700,
    });
    for (const [args, client] of [
      [[], "client-secret-two"],
      [["--new"], "dynamic_agent_client"],
      [["--account", "1"], "client-secret-one"],
    ] as const) {
      assert.match(run(["login", ...args], 1, client), /authorization was declined/);
    }
    assert.equal(store.accounts().find((a) => a.active)?.id, second);
  }
  console.log(process.versions.bun ? "bun" : "node");
}
