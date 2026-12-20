import { layer as childProcess } from "@effect/platform-node-shared/NodeChildProcessSpawner";
import { layer as fileSystem } from "@effect/platform-node-shared/NodeFileSystem";
import { layer as path } from "@effect/platform-node-shared/NodePath";
import { Layer } from "effect";

export const platform = childProcess.pipe(Layer.provideMerge(Layer.merge(fileSystem, path)));

export { application } from "./application.js";
export { resolveDataDir, resolveUserPaths } from "./config.js";
export type { PathOptions } from "./config.js";
