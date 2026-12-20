import { createModels, getOpenCodeSessionHeaders } from "@earendil-works/pi-ai";
import type { Api, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { Struct } from "effect";
import { application } from "./application.js";
import type { RequestStart } from "./session/runs.js";

const inferenceKeys = ["apiKey", "fetch", "reasoning", "temperature", "cacheRetention"] as const;

export interface Provider {
  model: Model<Api>;
  models: Pick<Models, "streamSimple">;
  inference?: Pick<SimpleStreamOptions, (typeof inferenceKeys)[number]>;
}

export function builtInModels() {
  const models = createModels();
  models.setProvider(openaiProvider());
  models.setProvider(opencodeGoProvider());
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

export function requestOptions(
  { model, inference }: Provider,
  sessionId: string,
  request: RequestStart,
): SimpleStreamOptions {
  return {
    ...Struct.pick(inference ?? {}, inferenceKeys),
    ...identity(model, sessionId),
    ...(request.purpose === "summary" && { maxTokens: request.maxTokens }),
  };
}
