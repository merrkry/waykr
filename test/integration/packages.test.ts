import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

it("runs the packed CLI, QuickJS worker and history reader outside the workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "waykr-pack-"));
  try {
    const modules = join(root, "node_modules");
    for (const name of ["client", "agent", "waykr"]) {
      const source = resolve("packages", name);
      const target = join(modules, name === "waykr" ? name : "@waykr/" + name);
      await mkdir(target, { recursive: true });
      const archive = join(root, name + ".tgz");
      execFileSync("pnpm", ["pack", "--out", archive], { cwd: source });
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", target]);

      // Link only declared third-party dependencies from the frozen install.
      // Workspace dependencies resolve to the other unpacked tarballs.
      const manifest: { dependencies: Record<string, string> } = JSON.parse(
        await readFile(join(target, "package.json"), "utf8"),
      );
      for (const [dependency, version] of Object.entries(manifest.dependencies)) {
        if (dependency.startsWith("@waykr/")) {
          expect(version).not.toContain("workspace:");
          continue;
        }
        const link = join(target, "node_modules", dependency);
        await mkdir(dirname(link), { recursive: true });
        await symlink(await realpath(join(source, "node_modules", dependency)), link, "dir");
      }
    }

    const app = join(modules, "waykr");
    const { bin, version }: { bin: { waykr: string }; version: string } = JSON.parse(
      await readFile(join(app, "package.json"), "utf8"),
    );
    await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
    await copyFile("dist/test/scenarios/packed.js", join(root, "packed.js"));
    await copyFile("dist/test/scenarios/response.js", join(root, "response.js"));
    for (const runtime of ["node", "bun"]) {
      const options = { cwd: root, encoding: "utf8", timeout: 10_000 } as const;
      const output = execFileSync(runtime, [join(app, bin.waykr), "--version"], options);
      expect(output.trim()).toBe("waykr v" + version);
      execFileSync(runtime, ["packed.js"], options);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
