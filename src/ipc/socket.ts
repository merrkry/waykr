import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Predicate } from "effect";

export class ConnectionError extends Error {}

function owner() {
  if (!process.getuid) {
    throw new ConnectionError("Waykr servers require Unix domain sockets");
  }
  return process.getuid();
}

async function privateDirectory(directory: string) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== owner() || (stat.mode & 0o777) !== 0o700) {
    throw new ConnectionError("Use a socket directory owned by the current user with mode 0700");
  }
}

export async function defaultSocket(
  paths: { dataDir: string; configPath?: string },
  create: boolean,
) {
  const runtime = process.env.XDG_RUNTIME_DIR;
  let directory: string;
  if (runtime && isAbsolute(runtime)) {
    await privateDirectory(runtime);
    directory = join(runtime, "waykr");
  } else {
    directory = join(tmpdir(), "waykr-" + owner());
    process.stderr.write(
      "XDG_RUNTIME_DIR is unavailable. Using " + directory + " for Waykr sockets.\n",
    );
  }
  if (create) {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!Predicate.hasProperty(error, "code") || error.code !== "EEXIST") {
        throw error;
      }
    }
  }
  const key = createHash("sha256")
    .update(JSON.stringify([paths.dataDir, paths.configPath]))
    .digest("hex")
    .slice(0, 20);
  return join(directory, key + ".sock");
}

// An IPC connection grants control over local tools. Never bind or dial in
// a shared directory, or follow a symlink in place of the endpoint.
export async function socketPath(input: string, action: "listen" | "connect") {
  const path = resolve(input);
  // libuv can silently truncate long Unix socket paths.
  if (
    !input ||
    input.includes("\0") ||
    Buffer.byteLength(path) > (process.platform === "linux" ? 107 : 103)
  ) {
    throw new ConnectionError("Invalid or too long socket path");
  }
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
      if (action === "listen") {
        await privateDirectory(dirname(path));
        return path;
      }
      throw new ConnectionError("No Waykr server at " + path);
    }
    throw error;
  }
  if (action === "listen") {
    throw new ConnectionError("Socket path already in use: " + path);
  }
  await privateDirectory(dirname(path));
  if (!stat.isSocket() || stat.uid !== owner()) {
    throw new ConnectionError("Expected a Unix socket owned by the current user");
  }
  return path;
}
