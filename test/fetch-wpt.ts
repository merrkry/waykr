import { hash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import wpt from "./wpt.json" with { type: "json" };

const root = join(".cache", "wpt", wpt.revision);
const upstream = "https://raw.githubusercontent.com/web-platform-tests/wpt/" + wpt.revision;

async function prepare(file: string, digest: string) {
  const path = join(root, file);
  try {
    if (hash("sha256", await readFile(path)) === digest) {
      return;
    }
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  const response = await fetch(upstream + "/" + file, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Cannot fetch WPT ${file} (HTTP ${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (hash("sha256", bytes) !== digest) {
    throw new Error(`SHA-256 mismatch for WPT ${file}`);
  }
  // Other test runs in this checkout must only see complete, verified files.
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, bytes);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

const files = Object.entries(wpt.resources);
for (const [file, { sha256 }] of Object.entries(wpt.suites)) {
  files.push([file, sha256]);
}
for (let i = 0; i < files.length; i += 6) {
  await Promise.all(files.slice(i, i + 6).map(([file, digest]) => prepare(file, digest)));
}
