import { fileURLToPath } from "node:url";

export const engine = "quickjs.wasm";
export const extensions = ["encoding", "headers", "structured-clone"].map((name) => ({
  name,
  file: name + ".so",
}));

export function assetPath(file: string) {
  return fileURLToPath(import.meta.resolve("quickjs-wasi/" + file));
}
