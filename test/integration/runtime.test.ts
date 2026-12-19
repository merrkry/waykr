import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { platform } from "../../src/platform.js";

for (const scenario of [
  "codemode",
  "process",
  "quickjs",
  "pool",
  "composition",
  "updates",
  "content",
  "spawn",
  "sources",
  "python",
  "management",
  "mcp",
  "mcp-calls",
  "mcp-http",
  "mcp-attachments",
  "harness",
  "compaction",
  "loop",
  "run",
  "exec",
  "patch",
  "environment",
  "session",
]) {
  it.live.each(["node", "bun"])(
    `%s runs the ${scenario} scenario`,
    (runtime) =>
      Effect.gen(function* () {
        const flags = runtime === "node" && scenario === "pool" ? ["--expose-gc"] : [];
        const host = yield* ChildProcess.make(
          runtime,
          [...flags, `dist/test/scenarios/${scenario}.js`],
          {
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
