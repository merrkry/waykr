import { expect, it } from "@effect/vitest";
import { parseExecSource } from "./exec.js";

it("only interprets options on the first line and preserves the source", () => {
  const code = '  // @exec: {"waitMs": 0, "useReservedSlot": false, "label": "build"}\nreturn 1';
  expect(parseExecSource(code)).toEqual({
    code,
    waitMs: 0,
    useReservedSlot: false,
    label: "build",
  });
  const plain = "const example = `\n// @exec: {}\n`";
  expect(parseExecSource(plain)).toEqual({ code: plain });
});

it.each([
  "not JSON",
  '{"label":" "}',
  '{"label":7}',
  JSON.stringify({ label: "x".repeat(257) }),
  "null",
  "[]",
  '{"code":"return 2"}',
  '{"unknown":true}',
  '{"useReservedSlot":"true"}',
  '{"waitMs":-1}',
  '{"waitMs":0.5}',
  '{"waitMs":1800001}',
])("rejects malformed or unsupported exec options %s", (options) => {
  expect(() => parseExecSource(`// @exec: ${options}\nreturn 1`)).toThrow(/@exec/);
});
