import { Record, Redacted } from "effect";

export function childEnv(env: Readonly<Record<string, string>>) {
  return Record.map(env, (value) => Redacted.make(value));
}
