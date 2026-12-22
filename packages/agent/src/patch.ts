import { applyHunks, parsePatch } from "@deepseek-ai/dsh-fs-patch";
import type { PatchOperation } from "@deepseek-ai/dsh-fs-patch";
import { Effect, FileSystem, Path, Semaphore } from "effect";
import { asInputError, invalid } from "./input.js";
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

type PlannedOp =
  | { kind: "delete"; path: string; source: string }
  | {
      kind: "write";
      create: boolean;
      target: string;
      content: string;
      mode?: number;
      removeSource?: string;
      change: string;
    };

type NormalizedOp = PatchOperation | { kind: "replace"; path: string; content: string };

function normalizeOps(
  ops: ReadonlyArray<PatchOperation>,
  resolve: (name: string) => string,
): Array<NormalizedOp> {
  const seen = new Map<string, { index: number; kind: NormalizedOp["kind"] }>();
  const result: Array<NormalizedOp> = [];
  for (const op of ops) {
    const move = op.kind === "update" ? op.moveTo : undefined;
    const key = resolve(op.path);
    const existing = seen.get(key);
    // Recognize a same-path delete/add pair as one atomic replacement of an existing file.
    if (op.kind === "add" && existing?.kind === "delete") {
      result[existing.index] = { kind: "replace", path: op.path, content: op.content };
      seen.set(key, { index: existing.index, kind: "replace" });
      continue;
    }
    for (const name of move === undefined ? [op.path] : [op.path, move]) {
      const resolved = resolve(name);
      if (seen.has(resolved)) {
        throw invalid(`Repeated patch path ${name}. Use one section per file.`);
      }
      seen.set(resolved, { index: result.length, kind: op.kind });
    }
    result.push(op);
  }
  return result;
}

export const makePatch = Effect.fnUntraced(function* (resolve: (name: string) => string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);

  const apply = Effect.fnUntraced(function* (patch: string) {
    if (patch.includes("\0")) {
      return yield* invalid("Patch text cannot contain NUL bytes");
    }
    const raw = yield* Effect.try({ try: () => parsePatch(patch), catch: asInputError });
    if (!raw.length) {
      return yield* invalid("Empty patch");
    }
    const ops = yield* Effect.try({
      try: () => normalizeOps(raw, resolve),
      catch: asInputError,
    });

    // Phase 1: validate targets and compute all outputs before touching the filesystem.
    const planned: Array<PlannedOp> = [];
    for (const op of ops) {
      const move = op.kind === "update" ? op.moveTo : undefined;
      const source = resolve(op.path);
      const target = resolve(move ?? op.path);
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

      if (op.kind === "add") {
        planned.push({
          kind: "write",
          create: true,
          target,
          content: op.content,
          change: `A ${op.path}`,
        });
        continue;
      }

      const info = yield* fs.lstat(source);
      if (info.type !== "File") {
        return yield* invalid(`${op.path} is not a regular file`);
      }
      if (op.kind === "delete") {
        planned.push({ kind: "delete", path: op.path, source });
        continue;
      }
      const mode = info.mode & 0o777;
      if (op.kind === "replace") {
        planned.push({
          kind: "write",
          create: false,
          target,
          content: op.content,
          mode,
          change: `M ${op.path}`,
        });
        continue;
      }
      const bytes = yield* collectBytes(fs.stream(source), maxPatchFileMiB * 1024 * 1024, op.path);
      const content = yield* Effect.try({ try: () => edit(bytes, op), catch: asInputError });
      planned.push({
        kind: "write",
        create,
        target,
        content,
        mode,
        ...(move !== undefined && { removeSource: source }),
        change: move !== undefined ? `R ${op.path} -> ${move}` : `M ${op.path}`,
      });
    }

    // Phase 2: stage on the destination filesystem and install atomically.
    const changes: Array<string> = [];
    const commits: Array<Effect.Effect<void, Error>> = [];
    for (const op of planned) {
      if (op.kind === "delete") {
        commits.push(fs.remove(op.source));
        changes.push(`D ${op.path}`);
        continue;
      }
      const directory = path.dirname(op.target);
      if (op.create) {
        yield* fs.makeDirectory(directory, { recursive: true });
      }
      const stage = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".waykr-" });
      const temp = path.join(stage, "file");
      yield* fs.writeFileString(temp, op.content);
      if (op.mode !== undefined) {
        yield* fs.chmod(temp, op.mode);
      }
      commits.push(op.create ? fs.link(temp, op.target) : fs.rename(temp, op.target));
      if (op.removeSource !== undefined) {
        commits.push(fs.remove(op.removeSource));
      }
      changes.push(op.change);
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
