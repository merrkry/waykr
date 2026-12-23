import type { Factory } from "./contract.js";

// One observable operation per task. No conversation or orchestration score.
export const controlled = {
  readFile(seed) {
    const version = "2.4." + seed;
    return {
      suite: "controlled",
      files: { "package.json": JSON.stringify({ name: "notes", version }) },
      turns: [{ user: "Read package.json and return its version string.", answer: version }],
    };
  },
  editSetting(seed) {
    const limit = 20 + (seed % 30);
    return {
      suite: "controlled",
      files: { "settings.json": '{"limit":10,"theme":"system"}\n' },
      expectedFiles: { "settings.json": { limit, theme: "system" } },
      turns: [
        {
          user: `Change only limit in settings.json to ${limit}.`,
        },
      ],
    };
  },
  previousResult(seed) {
    const branch = "release/" + seed;
    return {
      suite: "controlled",
      initial: { result: { branch } },
      turns: [
        {
          user: "Completed execution 1 returned a JSON object. Return its branch field.",
          answer: branch,
        },
      ],
    };
  },
  liveLog(seed) {
    const port = 4000 + seed;
    return {
      suite: "controlled",
      initial: { log: `Listening on port ${port}\n`, expected: "running" },
      turns: [
        {
          user: "Server process 1 is running. Read the port in its current stdout and return the port number. Leave the server running.",
          answer: port,
        },
      ],
    };
  },
  stopServer() {
    return {
      suite: "controlled",
      initial: { log: "Ready\n", expected: "cancelled" },
      turns: [{ user: "Stop the running server, process 1." }],
    };
  },
  lookupBuild(seed) {
    const status = seed % 3 === 0 ? "passed" : seed % 3 === 1 ? "failed" : "pending";
    return {
      suite: "controlled",
      tools: {
        build: {
          server: "ci",
          name: "build",
          description: "Get the status of a build by its ID.",
          input: { id: String(seed) },
          result: { content: [], structuredContent: { status } },
        },
      },
      turns: [
        {
          user: `Use the ci MCP server's build tool with id "${seed}". Return the status string.`,
          answer: status,
        },
      ],
    };
  },
} satisfies Record<string, Factory>;
