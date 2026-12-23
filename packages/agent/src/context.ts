import { Console, Effect, FileSystem, Path, Schema } from "effect";
import { Yaml } from "effect/encoding";

const frontmatter = Schema.decodeUnknownEffect(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    description: Schema.String,
    "disable-model-invocation": Schema.optionalKey(Schema.Boolean),
  }),
);
const openai = Schema.decodeUnknownEffect(
  Schema.Struct({
    policy: Schema.optionalKey(
      Schema.Struct({ allow_implicit_invocation: Schema.optionalKey(Schema.Boolean) }),
    ),
  }),
);

// Nearest first. Outside home, only the working directory contributes local guidance.
function directories(path: Path.Path, cwd: string, home: string) {
  const dirs = [cwd];
  for (let dir = cwd; dir !== home;) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      return [cwd];
    }
    dirs.push(parent);
    dir = parent;
  }
  return dirs;
}

const info = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.void,
    ),
  );
});

const singleLine = (text: string) => text.trim().replaceAll(/\s+/gu, " ");

const parseSkill = Effect.fnUntraced(function* (text: string, fallbackName: string) {
  const block = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\n---[ \t]*(?:\r?\n|$)/u.exec(text);
  if (!block?.[1]) {
    return yield* Effect.fail(new Error("Missing SKILL.md frontmatter"));
  }
  const data = yield* Effect.flatMap(Effect.fromResult(Yaml.parse(block[1])), frontmatter);
  const name = singleLine(data.name ?? "") || fallbackName;
  const description = singleLine(data.description);
  if (!description) {
    return yield* Effect.fail(new Error("Missing skill description"));
  }
  return { name, description, disabled: data["disable-model-invocation"] };
});

const allowsImplicitInvocation = Effect.fnUntraced(function* (file: string) {
  const metadata = yield* info(file);
  if (!metadata) {
    return true;
  }
  if (metadata.type !== "File") {
    return yield* Effect.fail(new Error("Expected a regular file at " + file));
  }
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file);
  const { policy } = yield* Effect.flatMap(Effect.fromResult(Yaml.parse(text)), openai);
  return policy?.allow_implicit_invocation !== false;
});

const skills = Effect.fnUntraced(function* (roots: Array<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const visited = new Set<string>();
  const names = new Set<string>();
  const lines: Array<string> = [];

  const visit = (dir: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      if ((yield* info(dir))?.type !== "Directory") {
        return;
      }
      const key = yield* fs.realPath(dir);
      if (visited.has(key)) {
        return;
      }
      visited.add(key);
      const file = path.join(dir, "SKILL.md");
      if ((yield* info(file))?.type === "File") {
        const source = yield* fs.realPath(file);
        if (visited.has(source)) {
          return;
        }
        visited.add(source);
        const text = yield* fs.readFileString(file);
        const { name, description, disabled } = yield* parseSkill(text, path.basename(dir));
        if (names.has(name)) {
          return;
        }
        // A disabled local skill still shadows a global skill with the same name.
        names.add(name);
        const policy = path.join(dir, "agents", "openai.yaml");
        if (!disabled && (yield* allowsImplicitInvocation(policy))) {
          lines.push(`- ${name}: ${description} (${file})`);
        }
        return;
      }
      const entries = yield* fs.readDirectoryEntries(dir);
      const children = entries.filter(
        ({ type }) => type === "Directory" || type === "SymbolicLink" || type === "Unknown",
      );
      for (const name of children.map((entry) => entry.name).sort()) {
        if (!name.startsWith(".") && name !== "node_modules") {
          yield* visit(path.join(dir, name));
        }
      }
    }).pipe(Effect.catch((error) => Console.warn(`Skipping skill at ${dir}: ${String(error)}`)));

  for (const root of roots) {
    yield* visit(root);
  }
  return lines.sort();
});

/** Automatic discovery only. Each source defaults to off for embedded sessions.
 * Enabled sources refresh on open and after compaction. */
export interface Discovery {
  /** Global ~/.agents/AGENTS.md and AGENTS.md from home through cwd. */
  agentsMd?: boolean;
  /** Global and local .agents/skills catalogs. */
  skills?: boolean;
}

export const loadContext = Effect.fn("loadContext")(function* (
  cwd: string,
  homeDir: string,
  discovery: Discovery,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.resolve(homeDir);
  const dirs = directories(path, cwd, home);
  const global = path.join(home, ".agents");
  const instructions: Array<string> = [];
  const seen = new Set<string>();
  for (const dir of discovery.agentsMd ? [...dirs, global] : []) {
    const file = path.join(dir, "AGENTS.md");
    if ((yield* info(file))?.type !== "File") {
      continue;
    }
    const key = yield* fs.realPath(file);
    if (!seen.has(key)) {
      seen.add(key);
      const text = (yield* fs.readFileString(file)).trim();
      if (text) {
        instructions.unshift(`## ${file}\n\n${text}`);
      }
    }
  }
  if (instructions.length > 1) {
    instructions.unshift("Where AGENTS.md instructions conflict, later files take precedence.");
  }
  const roots = dirs.map((dir) => path.join(dir, ".agents", "skills"));
  if (!dirs.includes(home)) {
    roots.push(path.join(global, "skills"));
  }
  const catalog = discovery.skills ? yield* skills(roots) : [];
  return {
    ...(instructions.length && { project_context: instructions.join("\n\n") }),
    ...(catalog.length && {
      skills: [
        "## Skills",
        "",
        "When a skill matches the task, read its SKILL.md for instructions.",
        "",
        ...catalog,
      ].join("\n"),
    }),
  };
});
