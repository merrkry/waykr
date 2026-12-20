import { expect, it } from "@effect/vitest";
import { Tool } from "effect/ai/McpSchema";
import { rankTools } from "./ranking.js";

const tool = (name: string, description = "") =>
  new Tool({ name, description, inputSchema: { type: "object" } });

it("keeps server and tool identity on ties, including names with separators", () => {
  const sources = [
    { server: "a__b", tools: [tool("c", "inspect"), tool("read")] },
    { server: "a", tools: [tool("b__c", "inspect"), tool("read")] },
  ];
  for (const query of ["inspect", "read"]) {
    const hits = rankTools(query, sources, 6, "global");
    expect(hits.map(({ server, tool }) => [server, tool.name])).toEqual([
      ["a__b", query === "read" ? "read" : "c"],
      ["a", query === "read" ? "read" : "b__c"],
    ]);
  }
});

it("prioritizes exact names, then query coverage, then name and text relevance", () => {
  const tools = [
    tool("window", "window"),
    tool("capture", "Take a screenshot of a window"),
    tool("screenshot_window_preview", "screenshot window"),
    tool("screenshot-window", "Capture a region"),
  ];
  const source = { server: "desktop", tools };
  expect(rankTools("Screenshot_Window", [source], 3, "server").map((hit) => hit.tool.name)).toEqual(
    ["screenshot-window", "screenshot_window_preview", "capture"],
  );
  expect(rankTools("window", [source], 1, "server")[0]?.tool.name).toBe("window");
});

it("ranks focused text above a longer description with the same term frequency", () => {
  const long = tool("logs", "Review build output, task errors and network requests");
  const short = tool("status", "Build output");
  const sources = [{ server: "ci", tools: [long, short] }];
  expect(rankTools("build", sources, 1, "server")[0]?.tool).toBe(short);
});

it("uses the server description only in global search and segments Chinese text", () => {
  const lookup = tool("listIssues", "搜索仓库问题");
  const source = { server: "git", description: "version control", tools: [lookup] };
  expect(rankTools("control", [source], 6, "global")).toEqual([{ server: "git", tool: lookup }]);
  expect(rankTools("control", [source], 6, "server")).toEqual([]);
  for (const query of ["仓库", "issue"]) {
    expect(rankTools(query, [source], 6, "server")[0]?.tool).toBe(lookup);
  }
  expect(rankTools("the", [source], 6, "server")).toEqual([]);
});

it("searches referenced schema fields through cycles and ignores unused definitions", () => {
  const ref = { $ref: "#/$defs/row~1item" };
  const lookup = new Tool({
    name: "lookup",
    inputSchema: {
      type: "object",
      properties: { rows: { items: ref }, broken: { $ref: "#/%" } },
      $defs: {
        "row/item": { properties: { manifestRef: { description: "artifact" }, next: ref } },
        unused: { description: "irrelevant" },
      },
    },
  });
  const sources = [{ server: "build", tools: [lookup] }];
  for (const query of ["manifest", "artifact"]) {
    expect(rankTools(query, sources, 6, "server")[0]?.tool).toBe(lookup);
  }
  expect(rankTools("irrelevant", sources, 6, "server")).toEqual([]);
});
