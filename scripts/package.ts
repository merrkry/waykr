import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetPath, engine, extensions } from "#agent/quickjs/assets.js";
import manifest from "../packages/agent/package.json" with { type: "json" };

const version = process.env.WAYKR_VERSION ?? manifest.version;
const archive = `dist/waykr-${process.platform}-${process.arch}.tar.gz`;
const assets = [engine, ...extensions.map(({ file }) => file)];

function compile(entry: string, output: string) {
  execFileSync(
    "bun",
    [
      "compile",
      "scripts/standalone.ts",
      "packages/agent/dist/quickjs/worker.js",
      "--define=WAYKR_ENTRY=" + JSON.stringify(entry),
      "--define=WAYKR_BUILD_VERSION=" + JSON.stringify(version),
      ...assets.map((file) => "--asset=" + assetPath(file)),
      "--outfile=" + output,
    ],
    { stdio: "inherit" },
  );
}

if (process.argv[2] === "--test") {
  await using root = await mkdtempDisposable(join(tmpdir(), "waykr-standalone-"));
  execFileSync("tar", ["-xzf", archive, "-C", root.path]);
  const options = {
    cwd: root.path,
    env: { HOME: root.path, PATH: root.path },
    encoding: "utf8",
    timeout: 15_000,
  } as const;
  const cli = join(root.path, "waykr");
  assert.equal(execFileSync(cli, ["--version"], options).trim(), "waykr v" + version);
  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 2, info: { name: "test", version: "1" } },
  };
  const response = execFileSync(cli, ["acp"], {
    ...options,
    input: JSON.stringify(initialize) + "\n",
  });
  assert.partialDeepStrictEqual(JSON.parse(response), {
    id: 1,
    result: { info: { name: "waykr", version } },
  });

  // Exercise the same worker, embedded modules and reader with offline inference.
  const scenario = join(root.path, "scenario");
  compile("../dist/test/scenarios/packed.js", scenario);
  execFileSync(scenario, [], options);
} else {
  compile("#waykr/cli.js", "dist/waykr");
  execFileSync("tar", ["-czf", archive, "-C", "dist", "waykr"]);
}
