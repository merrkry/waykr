import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { AuthError } from "@waykr/client/contract";
import { Predicate } from "effect";
import { directScope, issuer, resource } from "./tokens.js";

export interface LoginOptions {
  /** Choose a saved registration, or explicitly register another account. */
  account: number | "new";
  /** Override the system browser launcher. The URL can contain an ID token hint. Never log it. */
  openBrowser?: (url: string) => void | Promise<void>;
  signal?: AbortSignal;
}

const callbackPath = "/auth/callback";
const dynamic = "dynamic_agent_client";

function randomValue() {
  return randomBytes(32).toString("base64url");
}

async function launchBrowser(address: string) {
  const windows = process.platform === "win32";
  const command = windows ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = windows ? ["url.dll,FileProtocolHandler", address] : [address];
  const child = spawn(command, args, { stdio: "ignore" });
  child.unref();
  await once(child, "exit");
  if (child.exitCode !== 0) {
    throw new Error();
  }
}

export async function authorize(
  hostId: string,
  openBrowser: LoginOptions["openBrowser"],
  signal: AbortSignal,
  saved?: { clientId: string; idToken?: string },
) {
  signal.throwIfAborted();
  const state = randomValue();
  const nonce = randomValue();
  const verifier = randomValue();
  const callback = Promise.withResolvers<{ code: string; clientId: string }>();
  const server = createServer();
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new AuthError("Cannot start ChatGPT callback listener");
    }
    const host = "127.0.0.1:" + address.port;
    const redirectUri = "http://" + host + callbackPath;
    // Keep authorization parameters out of process arguments. Another local
    // user could observe the launch path, so never serve an ID token on it.
    const start = "/auth/start/" + randomValue();
    let launched = false;
    let consumed = false;
    server.on("request", (req, res) => {
      res.setHeader("Connection", "close");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      const reject = () => {
        res.statusCode = 400;
        res.end("Invalid sign-in callback.");
      };
      if (consumed || req.method !== "GET" || req.headers.host !== host) {
        reject();
        return;
      }
      if (!openBrowser && !launched && req.url === start) {
        launched = true;
        res.writeHead(302, { Location: url.href });
        res.end();
        return;
      }
      if (!req.url?.startsWith(callbackPath + "?")) {
        reject();
        return;
      }
      const params = new URLSearchParams(req.url.slice(callbackPath.length + 1));
      if (params.getAll("state").length !== 1 || params.get("state") !== state) {
        reject();
        return;
      }
      consumed = true;
      if (params.has("error")) {
        reject();
        callback.reject(new AuthError("ChatGPT authorization was declined or failed"));
        return;
      }
      const code = params.get("code");
      const clientId = params.get("client_id") ?? saved?.clientId;
      if (
        !code ||
        !clientId ||
        clientId === dynamic ||
        (saved && clientId !== saved.clientId) ||
        (params.has("iss") && params.get("iss") !== issuer) ||
        ["code", "client_id", "iss"].some((key) => params.getAll(key).length > 1)
      ) {
        reject();
        callback.reject(new AuthError("Invalid ChatGPT authorization response"));
        return;
      }
      res.end("Return to Waykr to finish signing in.");
      callback.resolve({ code, clientId });
    });
    const url = new URL(issuer + "/api/accounts/authorize");
    url.search = new URLSearchParams({
      client_id: saved?.clientId ?? dynamic,
      ...(!saved && { agent_name_hint: "Waykr" }),
      ...(openBrowser && saved?.idToken && { id_token_hint: saved.idToken }),
      ext_agent_host_id: hostId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: "openid profile email offline_access resource.invoke " + directScope,
      resource,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    const cancel = () =>
      callback.reject(
        Predicate.hasProperty(signal.reason, "name") && signal.reason.name === "TimeoutError"
          ? new AuthError("ChatGPT sign-in timed out. Start sign-in again")
          : new DOMException("ChatGPT sign-in cancelled", "AbortError"),
      );
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    server.on("error", () => callback.reject(new AuthError("ChatGPT callback listener failed")));
    try {
      void Promise.resolve()
        .then(() => (openBrowser ? openBrowser(url.href) : launchBrowser("http://" + host + start)))
        .catch(() => {
          callback.reject(new AuthError("Could not open the browser for ChatGPT sign-in"));
        });
      return { ...(await callback.promise), verifier, redirectUri, nonce };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
