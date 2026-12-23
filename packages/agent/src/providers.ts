import { createModels, getOpenCodeSessionHeaders } from "@earendil-works/pi-ai";
import type { Api, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { SignInRequiredError, authMessage } from "@waykr/client/contract";
import type { Auth, RequestStart } from "@waykr/client/contract";
import { Effect, Predicate, Struct } from "effect";
import { application } from "./application.js";
import { connectChatGPTPlan } from "./auth/plan.js";
import type { ChatGPTPlan } from "./auth/plan.js";
import { resource } from "./auth/tokens.js";
import type { Http } from "./auth/tokens.js";
import { invalid } from "./input.js";

const inferenceKeys = ["apiKey", "fetch", "reasoning", "temperature", "cacheRetention"] as const;

export interface Provider {
  model: Model<Api>;
  chatGPT?: ChatGPTPlan | undefined;
  models: Pick<Models, "streamSimple">;
  inference?: Pick<SimpleStreamOptions, (typeof inferenceKeys)[number]> & {
    /** Pin OpenRouter chat completions to one provider slug without fallback. */
    openRouterUpstream?: string;
  };
}

export const prepareProvider = Effect.fn("prepareProvider")(function* (
  model: Model<Api>,
  inference: Provider["inference"],
  auth: typeof Auth.Type | undefined,
  directory: string | undefined,
  http: Http,
) {
  const upstream = inference?.openRouterUpstream;
  if (upstream !== undefined) {
    if (model.provider !== "openrouter" || model.api !== "openai-completions") {
      return yield* invalid("Upstream selection requires OpenRouter chat completions");
    }
    if (typeof upstream !== "string" || !/^\S+$/.test(upstream)) {
      return yield* invalid("Expected an OpenRouter upstream slug");
    }
    model = {
      ...model,
      compat: {
        ...model.compat,
        openRouterRouting: { only: [upstream], allow_fallbacks: false },
      },
    };
  }
  if (auth?.type !== "chatgpt") {
    return { model, chatGPT: undefined };
  }
  if (
    model.provider !== "openai" ||
    model.api !== "openai-responses" ||
    model.baseUrl !== resource
  ) {
    return yield* invalid("ChatGPT requires an OpenAI Responses model");
  }
  if (!directory) {
    return yield* invalid("ChatGPT requires a data directory");
  }
  if (
    inference?.apiKey !== undefined ||
    inference?.fetch !== undefined ||
    inference?.temperature !== undefined
  ) {
    return yield* invalid("ChatGPT does not accept an API key, custom fetch or temperature");
  }
  const chatGPT = yield* Effect.tryPromise({
    try: () => connectChatGPTPlan(directory, auth.account, http),
    catch: (error) => (error instanceof SignInRequiredError ? error : invalid(authMessage(error))),
  });
  // The ChatGPT endpoint requires exec to be declared in additional_tools.
  // Keep the shared API-key model unchanged.
  return {
    model: {
      ...model,
      compat: {
        ...model.compat,
        supportsAdditionalTools: true,
        supportsMidConvoSystemMessages: true,
        supportsToolSearch: false,
      },
    },
    chatGPT,
  };
});

export function builtInModels() {
  const models = createModels();
  models.setProvider(openaiProvider());
  models.setProvider(opencodeGoProvider());
  models.setProvider(openrouterProvider());
  return models;
}

const userAgent = { custom: application.name + "/" + application.version };

function identity(model: Model<Api>, sessionId: string): SimpleStreamOptions {
  const origin = URL.parse(model.baseUrl)?.origin;
  if (model.provider === "opencode-go" && origin === "https://opencode.ai") {
    // Use Pi's routing header directly. Its general sessionId also enables
    // API-specific state and, on Responses, sets a cache key and request ID.
    const headers = getOpenCodeSessionHeaders(model, sessionId);
    return {
      identity: {
        userAgent,
        attribution: { name: application.name, url: "https://github.com/merrkry/waykr" },
      },
      ...(headers && { headers }),
    };
  }
  if (model.provider === "openai" && origin === "https://api.openai.com") {
    return { identity: { userAgent } };
  }
  return {};
}

export async function requestOptions(
  { model, inference, chatGPT }: Provider,
  sessionId: string,
  request: RequestStart,
  signal?: AbortSignal,
): Promise<SimpleStreamOptions> {
  if (chatGPT) {
    return {
      ...Struct.pick(inference ?? {}, ["reasoning", "cacheRetention"]),
      ...identity(model, sessionId),
      // Pi selects its ChatGPT encoding for a non-sk credential. Only the
      // endpoint-bound transport sees the real credential.
      apiKey: "chatgpt",
      fetch: await chatGPT.transport(signal),
      maxRetries: 0,
      onPayload: (payload) => {
        if (Predicate.hasProperty(payload, "input") && Array.isArray(payload.input)) {
          for (const item of payload.input) {
            if (Predicate.hasProperty(item, "role") && item.role === "system") {
              item.role = "developer";
            }
          }
        }
      },
    };
  }
  return {
    ...Struct.pick(inference ?? {}, inferenceKeys),
    ...identity(model, sessionId),
    ...(request.purpose === "summary" && { maxTokens: request.maxTokens }),
  };
}
