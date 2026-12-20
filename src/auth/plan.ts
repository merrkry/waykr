import { AuthError, SignInRequiredError } from "@waykr/client/contract";
import { Schema } from "effect";
import { application } from "../application.js";
import { openCredentials } from "./store.js";
import { accessToken, resource } from "./tokens.js";
import type { Http } from "./tokens.js";

const catalog = Schema.Struct({
  models: Schema.Array(Schema.Struct({ visibility: Schema.String })),
});
const isCatalog = Schema.is(catalog);
const isChoice = Schema.is(
  Schema.Struct({
    slug: Schema.NonEmptyString,
    display_name: Schema.NonEmptyString,
  }),
);

export async function connectChatGPTPlan(dataDir: string, account: number | undefined, http: Http) {
  using store = await openCredentials(dataDir);
  const selected = store
    .accounts()
    .find((a) => (account === undefined ? a.active : a.id === account));
  if (!selected?.signedIn) {
    throw new SignInRequiredError();
  }
  // Pin both the registration and installation. Another login may change
  // the active account, and a replacement database could reuse the same ID.
  const { hostId } = store;
  const { id } = selected;
  async function token(signal?: AbortSignal) {
    signal?.throwIfAborted();
    using current = await openCredentials(dataDir);
    if (current.hostId !== hostId) {
      throw new AuthError("ChatGPT credential store changed. Reopen this session");
    }
    return await current.withAccount(id, (record) => accessToken(record, http), signal);
  }
  return {
    async models(signal?: AbortSignal) {
      const access = await token(signal);
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(15_000);
      let response: Response;
      let body: unknown;
      try {
        response = await http(resource + "/models", {
          method: "GET",
          headers: {
            Authorization: "Bearer " + access,
            "User-Agent": application.name + "/" + application.version,
          },
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (response.ok) {
          body = await response.json();
        } else {
          await response.body?.cancel();
        }
      } catch {
        signal?.throwIfAborted();
        throw new AuthError("Could not load ChatGPT models");
      }
      if (!response.ok) {
        throw new AuthError("Could not load ChatGPT models (HTTP " + response.status + ")");
      }
      if (!isCatalog(body)) {
        throw new AuthError("Invalid ChatGPT model catalog");
      }
      return body.models
        .filter((model) => model.visibility === "list")
        .map((model) => {
          if (!isChoice(model)) {
            throw new AuthError("Invalid ChatGPT model entry");
          }
          return { id: model.slug, name: model.display_name };
        });
    },
    async transport(signal?: AbortSignal): Promise<typeof fetch> {
      const access = await token(signal);
      signal?.throwIfAborted();
      return async (url, init) => {
        if (String(url) !== resource + "/responses" || init?.method !== "POST") {
          throw new AuthError("Unexpected ChatGPT request destination");
        }
        const headers = new Headers(init.headers);
        headers.delete("OpenAI-Organization");
        headers.delete("OpenAI-Project");
        headers.set("Authorization", "Bearer " + access);
        return http(resource + "/responses", { ...init, headers, redirect: "error" });
      };
    },
  };
}

export type ChatGPTPlan = Awaited<ReturnType<typeof connectChatGPTPlan>>;
