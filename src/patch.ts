import { applyHunks, parsePatch } from "@deepseek-ai/dsh-fs-patch";
import type { PatchOperation } from "@deepseek-ai/dsh-fs-patch";
import { Effect, FileSystem, Path, Semaphore } from "effect";
import { asInputError, invalid } from "./execution/history.js";
import { collectBytes } from "./execution/io.js";

// The patch engine materializes both versions and their lines in host memory.
export const maxPatchFileMiB = 16;

type Update = Extract<PatchOperation, { kind: "update" }>;

function edit(bytes: Uint8Array, op: Update) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes("\0")) {
      throw new Error();
    }
  } catch {
    throw new Error(`${op.path} is not a UTF-8 text file`);
  }
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = text.includes("\r\n");
  const result = applyHunks(text.slice(bom.length).replaceAll("\r\n", "\n"), op.hunks);
  if (!result.ok) {
    const { hunkLineNumber, pattern } = result.failure;
    const context = pattern.join("\n").slice(0, 300);
    throw new Error(
      `${op.path} did not match patch line ${hunkLineNumber}. Re-read the file and retry with matching context:\n${context}`,
    );
  }
  return bom + (crlf ? result.after.replaceAll("\n", "\r\n") : result.after);
}

export const makePatch = Effect.fnUntraced(function* (resolve: (name: string) => string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);

  const apply = Effect.fnUntraced(function* (patch: string) {
    if (patch.includes("\0")) {
      return yield* invalid("Patch text cannot contain NUL bytes");
    }
    const ops = yield* Effect.try({ try: () => parsePatch(patch), catch: asInputError });
    if (!ops.length) {
      return yield* invalid("Empty patch");
    }
    const paths = new Set<string>();
    const changes: Array<string> = [];
    const commits: Array<Effect.Effect<void, Error>> = [];
    for (const op of ops) {
      const move = op.kind === "update" ? op.moveTo : undefined;
      const source = resolve(op.path);
      const target = resolve(move ?? op.path);
      for (const name of move === undefined ? [op.path] : [op.path, move]) {
        const key = resolve(name);
        if (paths.has(key)) {
          return yield* invalid(`Repeated patch path ${name}. Use one section per file.`);
        }
        paths.add(key);
      }
      const create = op.kind === "add" || move !== undefined;
      if (create) {
        const exists = yield* fs.lstat(target).pipe(
          Effect.as(true),
          Effect.catchIf(
            (e) => e.reason._tag === "NotFound",
            () => Effect.succeed(false),
          ),
        );
        if (exists) {
          return yield* invalid(`${target} already exists. Use Update File to edit it.`);
        }
      }

      let content: string;
      let mode: number | undefined;
      if (op.kind === "add") {
        content = op.content;
      } else {
        const info = yield* fs.lstat(source);
        if (info.type !== "File") {
          return yield* invalid(`${op.path} is not a regular file`);
        }
        if (op.kind === "delete") {
          commits.push(fs.remove(source));
          changes.push(`D ${op.path}`);
          continue;
        }
        mode = info.mode & 0o777;
        const bytes = yield* collectBytes(
          fs.stream(source),
          maxPatchFileMiB * 1024 * 1024,
          op.path,
        );
        content = yield* Effect.try({ try: () => edit(bytes, op), catch: asInputError });
      }

      // Stage on the destination filesystem. A stale hunk in a later file must
      // leave all original files intact. Installing each file is atomic.
      const directory = path.dirname(target);
      if (create) {
        yield* fs.makeDirectory(directory, { recursive: true });
      }
      const stage = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".waykr-" });
      const temp = path.join(stage, "file");
      yield* fs.writeFileString(temp, content);
      if (mode !== undefined) {
        yield* fs.chmod(temp, mode);
      }
      commits.push(create ? fs.link(temp, target) : fs.rename(temp, target));
      if (move !== undefined) {
        commits.push(fs.remove(source));
      }
      changes.push(
        move !== undefined ? `R ${op.path} -> ${move}` : `${create ? "A" : "M"} ${op.path}`,
      );
    }

    yield* Effect.all(commits, { discard: true }).pipe(
      Effect.uninterruptible,
      Effect.mapError(
        (e) => new Error(`Patch may be partially applied. Check the files. ${e.message}`),
      ),
    );
    return changes;
  });

  return (patch: string) => lock.withPermits(1)(Effect.scoped(apply(patch)));
});
