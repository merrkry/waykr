import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { platform } from "@waykr/agent/platform";

for (const scenario of [
  "codemode",
  "process",
  "quickjs",
  "url-wpt",
  "pool",
  "resources",
  "composition",
  "updates",
  "content",
  "spawn",
  "sources",
  "records",
  "values",
  "presentation",
  "publications",
  "python",
  "reserved-slot",
  "mcp",
  "mcp-calls",
  "mcp-http",
  "mcp-attachments",
  "harness",
  "compaction",
  "cache",
  "context",
  "config",
  "credentials",
  "login",
  "auth-cli",
  "acp",
  "acp-server",
  "process-env",
  "server",
  "remote",
  "catalog",
  "ownership",
  "recovery",
  "submission",
  "detach",
  "loop",
  "run",
  "exec",
  "evaluation",
  "evaluation-io",
  "providers",
  "retry",
  "tool-environment",
  "chatgpt",
  "patch",
  "environment",
  "session",
]) {
  it.live.each(["node", "bun"])(
    `%s runs the ${scenario} scenario`,
    (runtime) =>
      Effect.gen(function* () {
        const flags = runtime === "node" && scenario === "pool" ? ["--expose-gc"] : [];
        // Bun resolves the home directory at process startup.
        const root = [
          "context",
          "config",
          "credentials",
          "login",
          "auth-cli",
          "acp",
          "acp-server",
          "process-env",
          "server",
          "remote",
          "catalog",
          "ownership",
          "recovery",
          "submission",
          "detach",
          "providers",
          "retry",
          "evaluation",
          "evaluation-io",
          "tool-environment",
          "chatgpt",
        ].includes(scenario)
          ? yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          : undefined;
        const host = yield* ChildProcess.make(
          runtime,
          [...flags, `dist/test/scenarios/${scenario}.js`, ...(root ? [root] : [])],
          {
            ...(root && {
              env: {
                HOME: root + "/home",
                ...(scenario.startsWith("evaluation") && { XDG_DATA_HOME: root + "/data" }),
              },
              extendEnv: true,
            }),
            stderr: "inherit",
            forceKillAfter: "1 second",
          },
        );
        const output = yield* host.stdout.pipe(Stream.decodeText(), Stream.mkString);
        expect(yield* host.exitCode).toBe(0);
        expect(output.trim()).toBe(runtime);
      }).pipe(Effect.provide(platform)),
    10_000,
  );
}
