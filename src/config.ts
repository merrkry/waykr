import { Effect, FileSystem, Path, Result, Schema, SchemaIssue } from "effect";
import { Jsonc } from "effect/encoding";
import { UserDirectories } from "effect/persistence";
import { invalid } from "./input.js";

export interface HostOptions {
  /** Omit for a temporary store removed when the host closes. */
  dataDir?: string;
  /** Read session defaults from this JSONC file once, before opening storage. */
  configPath?: string;
}

const name = Schema.NonEmptyString.check(Schema.isTrimmed());
const limit = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)));

export const Config = Schema.Struct({
  version: Schema.Literal(1),
  model: Schema.optionalKey(Schema.Struct({ provider: name, id: name })),
  discovery: Schema.optionalKey(
    Schema.Struct({
      agentsMd: Schema.optionalKey(Schema.Boolean),
      skills: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  limits: Schema.optionalKey(
    Schema.Struct({
      maxRunning: limit,
      managementTimeoutMs: limit,
      maxRecords: limit,
      maxResultBytes: limit,
      resultBytes: limit,
      historyBytes: limit,
    }),
  ),
});
const decode = Schema.decodeUnknownEffect(Config, { onExcessProperty: "error" });
const format = SchemaIssue.makeFormatterStandardSchemaV1();

export const readConfig = Effect.fn("readConfig")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!file) {
    return yield* invalid("Expected a configuration file");
  }
  const filename = path.resolve(file);
  const parsed = Jsonc.parse(yield* fs.readFileString(filename));
  if (Result.isFailure(parsed)) {
    return yield* invalid(filename + ": " + parsed.failure.message);
  }
  return yield* decode(parsed.success).pipe(
    Effect.mapError((error) => {
      // Invalid settings may contain credentials. Only report paths and expectations.
      const fields = format(error.issue).issues.map(({ path, message }) =>
        [...(path ?? []), message].join(": "),
      );
      return invalid(filename + ": " + fields.join(", "));
    }),
  );
});

export const resolveUserPaths = Effect.fn("resolveUserPaths")(function* (options: HostOptions) {
  const path = yield* Path.Path;
  const dirs = UserDirectories.make();
  const dataDir = options.dataDir === undefined ? yield* dirs.data("waykr") : options.dataDir;
  if (options.dataDir === undefined && !path.isAbsolute(dataDir)) {
    return yield* invalid("Expected an absolute user data directory");
  }
  if (!dataDir || options.configPath === "") {
    return yield* invalid("Expected non-empty paths");
  }
  if (options.configPath !== undefined) {
    return { dataDir: path.resolve(dataDir), configPath: path.resolve(options.configPath) };
  }
  const fs = yield* FileSystem.FileSystem;
  const configPath = path.join(yield* dirs.config("waykr"), "config.jsonc");
  if (!path.isAbsolute(configPath)) {
    return yield* invalid("Expected an absolute user configuration directory");
  }
  return { dataDir: path.resolve(dataDir), ...((yield* fs.exists(configPath)) && { configPath }) };
});
