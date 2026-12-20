import { resolve } from "node:path";
import { AuthError } from "@waykr/client/contract";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { authorize } from "./authorize.js";
import type { LoginOptions } from "./authorize.js";
import { connectChatGPTPlan } from "./plan.js";
import { openCredentials } from "./store.js";
import type { Identity, RegistrationAccess } from "./store.js";
import { directScope, exchange, issuer, signOut } from "./tokens.js";
import type { Http } from "./tokens.js";

type Authorization = Awaited<ReturnType<typeof authorize>>;

async function verifyIdentity(
  http: Http,
  response: Authorization,
  idToken: string,
): Promise<Identity> {
  const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"), {
    [customFetch]: http,
  });
  try {
    const { payload } = await jwtVerify(idToken, keys, {
      algorithms: ["RS256"],
      issuer,
      audience: response.clientId,
      requiredClaims: ["sub", "exp", "iat", "nonce"],
    });
    if (
      typeof payload.sub !== "string" ||
      !payload.sub ||
      payload.nonce !== response.nonce ||
      (payload.azp !== undefined && payload.azp !== response.clientId) ||
      (Array.isArray(payload.aud) && payload.aud.length !== 1)
    ) {
      throw new Error();
    }
    return {
      subject: payload.sub,
      ...(typeof payload.email === "string" && { email: payload.email }),
    };
  } catch {
    // jose errors can include the token payload.
    throw new AuthError("Could not verify ChatGPT identity");
  }
}

export function makeChatGPT(directory: string, http: Http) {
  if (!directory) {
    throw new AuthError("A data directory is required to store credentials");
  }
  const dataDir = resolve(directory);
  return {
    /** Return the selected account’s visible ChatGPT models in service order. */
    async models(account?: number, signal?: AbortSignal) {
      return (await connectChatGPTPlan(dataDir, account, http)).models(signal);
    },
    async accounts() {
      using store = await openCredentials(dataDir);
      return store.accounts();
    },
    async login({ account, openBrowser, signal }: LoginOptions) {
      const timeout = AbortSignal.timeout(300_000);
      const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
      cancel.throwIfAborted();
      using store = await openCredentials(dataDir);
      const finish = async (registration: RegistrationAccess, response: Authorization) => {
        cancel.throwIfAborted();
        const tokens = await exchange(http, registration, response);
        const identity = await verifyIdentity(http, response, tokens.idToken);
        cancel.throwIfAborted();
        if (!tokens.scopes.includes(directScope)) {
          throw new AuthError("ChatGPT plan usage was not granted");
        }
        registration.signIn(identity, tokens);
        return registration.record.id;
      };
      if (account === "new") {
        const response = await authorize(store.hostId, openBrowser, cancel);
        // Keep the issued client ID even if the one-use code cannot be exchanged.
        const id = store.register(response.clientId);
        return await store.withAccount(
          id,
          (registration) => finish(registration, response),
          cancel,
        );
      }
      return await store.withAccount(
        account,
        async (registration) => {
          const { clientId, tokens } = registration.record;
          const response = await authorize(store.hostId, openBrowser, cancel, {
            clientId,
            ...(tokens && { idToken: tokens.idToken }),
          });
          return finish(registration, response);
        },
        cancel,
      );
    },
    async logout(account: number, signal?: AbortSignal) {
      using store = await openCredentials(dataDir);
      return await store.withAccount(
        account,
        (registration) => signOut(registration, http),
        signal,
      );
    },
  };
}

export function chatGPT({ dataDir }: { dataDir: string }) {
  return makeChatGPT(dataDir, fetch);
}
