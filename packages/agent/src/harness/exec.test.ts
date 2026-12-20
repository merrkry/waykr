import { expect, it } from "@effect/vitest";
import { parseExecSource } from "./exec.js";

it("only interprets options on the first line and preserves the source", () => {
  const code = '  // @exec: {"waitMs": 0, "management": false}\nreturn 1';
  expect(parseExecSource(code)).toEqual({ code, waitMs: 0, management: false });
  const plain = "const example = `\n// @exec: {}\n`";
  expect(parseExecSource(plain)).toEqual({ code: plain });
});

it.each([
  "not JSON",
  "null",
  "[]",
  '{"code":"return 2"}',
  '{"unknown":true}',
  '{"management":"true"}',
  '{"waitMs":-1}',
  '{"waitMs":0.5}',
  '{"waitMs":1800001}',
])("rejects malformed or unsupported exec options %s", (options) => {
  expect(() => parseExecSource(`// @exec: ${options}\nreturn 1`)).toThrow(/@exec/);
});
