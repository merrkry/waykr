import { setTimeout } from "node:timers/promises";
import { Predicate, Schema } from "effect";
import { AuthError } from "./error.js";
import type { RegistrationAccess, Tokens } from "./store.js";

export const issuer = "https://auth.openai.com";
export const resource = "https://api.openai.com/v1";
export const directScope = "chatgpt.tokens.use.direct";
export type Http = (url: string, init: RequestInit) => Promise<Response>;

const grant = Schema.Struct({
  token_type: Schema.String,
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  scope: Schema.optionalKey(Schema.NonEmptyString),
  id_token: Schema.optionalKey(Schema.NonEmptyString),
});
const isGrant = Schema.is(grant);

const invalidRefresh = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

function errorCode(body: unknown) {
  if (Predicate.hasProperty(body, "code") && typeof body.code === "string") {
    return body.code;
  }
  if (!Predicate.hasProperty(body, "error")) {
    return;
  }
  const error = body.error;
  if (typeof error === "string") {
    return error;
  }
  if (Predicate.hasProperty(error, "code") && typeof error.code === "string") {
    return error.code;
  }
}

export async function exchange(
  http: Http,
  account: RegistrationAccess,
  authorization?: { code: string; verifier: string; redirectUri: string },
): Promise<Tokens> {
  const { clientId, tokens } = account.record;
  const previous = authorization ? null : tokens;
  const body = new URLSearchParams({ client_id: clientId, resource });
  if (authorization) {
    body.set("grant_type", "authorization_code");
    body.set("code", authorization.code);
    body.set("code_verifier", authorization.verifier);
    body.set("redirect_uri", authorization.redirectUri);
  } else if (previous) {
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", previous.refresh);
  } else {
    throw new AuthError("Sign in with ChatGPT first");
  }
  // Once sent, finish a rotating refresh even if the initiating run is
  // cancelled. Dropping the replacement can invalidate the saved session.
  let response: Response;
  let payload: unknown;
  try {
    response = await http(issuer + "/api/accounts/oauth/token", {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    payload = await response.json();
  } catch {
    throw new AuthError("ChatGPT token exchange failed");
  }
  if (!response.ok) {
    const code = errorCode(payload);
    if (previous && code && invalidRefresh.has(code)) {
      account.clear();
      throw new AuthError("ChatGPT session expired. Sign in again");
    }
    throw new AuthError("ChatGPT token exchange failed (HTTP " + response.status + ")");
  }
  if (!isGrant(payload) || payload.token_type.toLowerCase() !== "bearer") {
    throw new AuthError("Invalid ChatGPT token response");
  }
  const scopes = payload.scope?.trim().split(/\s+/u) ?? previous?.scopes;
  const expiresAt = Date.now() + payload.expires_in * 1000;
  // Only a validated interactive sign-in replaces the retained identity hint.
  const idToken = previous?.idToken ?? payload.id_token;
  if (!scopes || !idToken || !Number.isSafeInteger(expiresAt)) {
    throw new AuthError("Incomplete ChatGPT token response");
  }
  return {
    access: payload.access_token,
    refresh: payload.refresh_token,
    expiresAt,
    scopes,
    idToken,
  };
}

export async function accessToken(account: RegistrationAccess, http: Http) {
  let { tokens } = account.record;
  if (!tokens) {
    throw new AuthError("Sign in with ChatGPT first");
  }
  if (tokens.expiresAt <= Date.now() + 180_000) {
    tokens = await exchange(http, account);
    account.rotate(tokens);
  }
  if (!tokens.scopes.includes(directScope)) {
    throw new AuthError("ChatGPT plan usage was not granted");
  }
  return tokens.access;
}

async function revoke(account: RegistrationAccess, http: Http) {
  const { tokens, clientId } = account.record;
  if (!tokens) {
    return "signed-out";
  }
  for (const delay of [0, 250, 1000]) {
    if (delay) {
      await setTimeout(delay);
    }
    try {
      const options = { signal: AbortSignal.timeout(5000), redirect: "error" } as const;
      const discovery = await http(issuer + "/.well-known/openid-configuration", options);
      if (discovery.status >= 500) {
        continue;
      }
      if (!discovery.ok) {
        break;
      }
      const metadata: unknown = await discovery.json();
      if (
        !Predicate.hasProperty(metadata, "issuer") ||
        metadata.issuer !== issuer ||
        !Predicate.hasProperty(metadata, "revocation_endpoint") ||
        typeof metadata.revocation_endpoint !== "string"
      ) {
        break;
      }
      const endpoint = URL.parse(metadata.revocation_endpoint);
      if (!endpoint || endpoint.origin !== issuer || endpoint.username || endpoint.password) {
        break;
      }
      const response = await http(endpoint.href, {
        ...options,
        method: "POST",
        body: new URLSearchParams({
          token: tokens.refresh,
          token_type_hint: "refresh_token",
          client_id: clientId,
        }),
      });
      if (response.status === 200 && (await response.text()) === "") {
        return "revoked";
      }
      if (response.status < 500) {
        break;
      }
    } catch {
      // Retry transient failures without exposing the request or response.
    }
  }
  return "unconfirmed";
}

export async function signOut(account: RegistrationAccess, http: Http) {
  try {
    return await revoke(account, http);
  } finally {
    account.clear();
  }
}
