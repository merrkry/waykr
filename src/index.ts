import { createModels } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openLocalHost } from "./host.js";
import type { HostOptions } from "./host.js";

export type { Discovery } from "./context.js";
export type { HostOptions, SessionOptions } from "./host.js";
export type { McpServer } from "./mcp/client.js";
export type { RunOptions, RunEvent } from "./harness/run.js";
export type { RequestRecord, RunRecord, RunResult } from "./session/runs.js";

/** Open an embedded host. Closing it stops all sessions before releasing storage. */
export function openHost(options: HostOptions = {}) {
  const models = createModels();
  models.setProvider(openaiProvider());
  models.setProvider(opencodeGoProvider());
  return openLocalHost(options, models);
}
export type Host = Awaited<ReturnType<typeof openHost>>;
export type Agent = Awaited<ReturnType<Host["createSession"]>>;
