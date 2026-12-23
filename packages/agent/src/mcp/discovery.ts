import { Clock, Effect, Result } from "effect";
import type { Schema } from "effect";
import type { Tool } from "effect/ai/McpSchema";
import { parseJson } from "../json.js";
import { rankTools } from "./ranking.js";
import type { SearchSource } from "./ranking.js";
import type { Catalog, Registry } from "./registry.js";

const pageBytes = 8 * 1024;
const searchLimit = 6;
const clip = (value: string, limit: number) =>
  value.length <= limit ? value : value.slice(0, limit - 1) + "…";

const access = (key: string) =>
  /^[A-Za-z_$][a-zA-Z0-9_$]*$/.test(key) ? "." + key : "[" + JSON.stringify(key) + "]";

function callHint(server: string, tool: string) {
  if ([server, tool].some((name) => name === "then" || name === "toJSON")) {
    return "mcp(" + JSON.stringify(server) + ", " + JSON.stringify(tool) + ", toolInput)";
  }
  return "mcp" + access(server) + access(tool) + "(toolInput)";
}

const searchHint = (server: string) =>
  'mcpCatalog.search("what you need", {server: ' + JSON.stringify(server) + "})";

export function servers(registry: Registry) {
  return registry.inventory().map((row) => ({ ...row, search: searchHint(row.name) }));
}

export function summary(registry: Registry) {
  const rows = registry.inventory();
  const header =
    'Configured MCP servers (data). Use mcpCatalog.servers() for details.\nFind tools with mcpCatalog.search("what you need", {server: "alias"}) or mcpCatalog.tools("alias").';
  // Shorten descriptions across the whole inventory before dropping any aliases.
  for (const limit of [160, 80, 40, 20, 0]) {
    const lines = rows.map(({ name, status, description, count }) =>
      JSON.stringify({
        name,
        status,
        count,
        description: limit && description ? clip(description, limit) : undefined,
      }),
    );
    const text = [header, ...lines].join("\n");
    if (Buffer.byteLength(text) <= 2048) {
      return text;
    }
  }
  let text = header;
  for (const { name } of rows) {
    const line = "\n" + JSON.stringify(name);
    if (Buffer.byteLength(text + line + "\n…") > 2048) {
      return text + "\n…";
    }
    text += line;
  }
  return text;
}

export const withCatalog = Effect.fnUntraced(function* (
  registry: Registry,
  server: string,
  { cursor, refresh }: { cursor?: string; refresh?: boolean },
  read: (catalog: Catalog) => Schema.Json,
): Effect.fn.Return<Schema.Json, Error> {
  const entry = registry.server(server);
  if (!entry) {
    return { server, status: "unconfigured" };
  }
  if (cursor !== undefined && refresh) {
    return yield* Effect.fail(new Error("Cannot refresh while paging through an MCP catalog"));
  }
  const result =
    cursor === undefined
      ? yield* Effect.result(entry.get(refresh))
      : Result.succeed(entry.snapshot());
  if (Result.isFailure(result)) {
    return { server, status: "unavailable", error: result.failure.message };
  }
  const catalog = result.success;
  if (!catalog) {
    return yield* Effect.fail(new Error("Expired MCP cursor"));
  }
  return yield* Effect.try({
    try: () => read(catalog),
    catch: (error) => (error instanceof Error ? error : new Error("Cannot read MCP catalog")),
  });
});

export function describe(server: string, name: string, catalog: Catalog) {
  const tool = catalog.tools.get(name);
  if (!tool) {
    return { server, status: "unknown tool", name, search: searchHint(server) };
  }
  const encoded = JSON.stringify({
    server,
    status: "ready",
    call: callHint(server, name),
    returns:
      "McpJob. Use const reply = await job.result(), then await reply.json() for MCP fields. For media use reply.source.content.reader(). Return image(part.reference.source) or pass the source to stdin. Both views read the same call.",
    tool,
  });
  if (Buffer.byteLength(encoded) > 1024 * 1024) {
    throw new Error("MCP tool description exceeds 1 MiB");
  }
  return parseJson(encoded);
}

function description(tool: Tool) {
  const text = tool.description || tool.title;
  return text ? { description: clip(text, 256) } : {};
}

// Keep identifiers intact. An alias and a tool name always fit together, even
// if every character needs a six-byte JSON escape.
function fit<T>(items: Iterable<T>) {
  const page = [];
  let bytes = 1;
  for (const item of items) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > pageBytes) {
      break;
    }
    page.push(item);
  }
  return page;
}

function* signatures(server: string, catalog: Catalog) {
  for (const tool of catalog.tools.values()) {
    yield {
      name: tool.name,
      ...description(tool),
      call: callHint(server, tool.name),
      inputSchema: tool.inputSchema,
    };
  }
}

function* toolNames(catalog: Catalog, offset: number) {
  let index = 0;
  for (const name of catalog.tools.keys()) {
    if (index++ >= offset) {
      yield { name };
    }
  }
}

export function listTools(server: string, catalog: Catalog, cursor?: string) {
  const offset = cursor === undefined ? 0 : Number(cursor.split(":")[1]);
  if (
    cursor !== undefined &&
    (cursor !== catalog.id + ":" + offset ||
      !Number.isSafeInteger(offset) ||
      offset <= 0 ||
      offset >= catalog.tools.size)
  ) {
    throw new Error("Invalid or expired MCP cursor");
  }
  const info = {
    server,
    status: "ready",
    count: catalog.tools.size,
    returns: "McpJob. Use const reply = await job.result(), then await reply.json().",
    search: searchHint(server),
    describe: "mcpCatalog.describe(" + JSON.stringify(server) + ", tool.name)",
    ...(catalog.instructions && { instructions: clip(catalog.instructions, 1024) }),
  };
  if (offset === 0) {
    const tools = fit(signatures(server, catalog));
    if (tools.length === catalog.tools.size) {
      return { ...info, tools: parseJson(JSON.stringify(tools)) };
    }
  }
  const tools = fit(toolNames(catalog, offset));
  const next = offset + tools.length;
  return {
    ...info,
    tools,
    ...(next < catalog.tools.size && { nextCursor: catalog.id + ":" + next }),
  };
}

function searchResults(
  query: string,
  sources: ReadonlyArray<SearchSource>,
  scope: "server" | "global",
) {
  // One extra hit distinguishes a full page from truncated results.
  const hits = rankTools(query, sources, searchLimit + 1, scope);
  const matches = hits.slice(0, searchLimit).map(({ server, tool }, index) => {
    const brief = {
      server,
      name: tool.name,
      ...description(tool),
      describe:
        "mcpCatalog.describe(" + JSON.stringify(server) + ", " + JSON.stringify(tool.name) + ")",
    };
    if (index >= 2) {
      return brief;
    }
    const required = tool.inputSchema.required ?? [];
    return {
      ...brief,
      call: callHint(server, tool.name),
      returns: "McpJob",
      ...(Buffer.byteLength(JSON.stringify(required)) <= 2048 && { required }),
    };
  });
  const full = fit(matches);
  const compact = full.length < matches.length;
  const results = compact ? fit(matches.map(({ server, name }) => ({ server, name }))) : full;
  return {
    tools: results,
    ...(compact && { compact: true }),
    ...(results.length < hits.length && { truncated: true }),
  };
}

export const search = Effect.fnUntraced(function* (
  registry: Registry,
  query: string,
  server?: string,
) {
  if (server !== undefined) {
    return yield* withCatalog(registry, server, {}, (catalog) => ({
      server,
      status: "ready",
      ...searchResults(query, [{ server, tools: catalog.tools.values() }], "server"),
    }));
  }
  const now = yield* Clock.currentTimeMillis;
  const sources: Array<SearchSource> = [];
  const unsearched = [];
  for (const row of registry.inventory()) {
    const catalog = registry.server(row.name)?.snapshot();
    if (!catalog || catalog.expires <= now) {
      unsearched.push({ name: row.name, status: catalog ? "expired" : row.status });
      continue;
    }
    sources.push({
      server: row.name,
      tools: catalog.tools.values(),
      ...(row.description && { description: row.description }),
    });
  }
  return { ...searchResults(query, sources, "global"), unsearched };
});
