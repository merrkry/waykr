import { bool, compile, int, obj, opt, str } from "@earendil-works/pi-schema";

export const maxWaitMs = 30 * 60 * 1000;

const options = {
  waitMs: opt(
    int({
      minimum: 0,
      maximum: maxWaitMs,
      description: "Maximum observation time in ms, default 1000. Waiting never cancels work.",
    }),
  ),
  management: opt(
    bool({
      description:
        "If normal slots are full, set true to use a reserved, time-limited slot. It can inspect, cancel or release existing work but cannot launch new work.",
    }),
  ),
};

export const execParameters = obj(
  { code: str({ description: "JavaScript async function body." }), ...options },
  { open: false },
);

const pragma = compile(obj(options, { open: false }));

// Leave the comment in the source so QuickJS line numbers match the submitted code.
export function parseExecSource(code: string) {
  const match = /^[ \t]*\/\/[ \t]*@exec:[ \t]*([^\r\n]*)/.exec(code);
  if (match?.[1] === undefined) {
    return { code };
  }
  let value: unknown;
  try {
    value = JSON.parse(match[1]);
  } catch {
    throw new Error('Expected JSON on the first line, e.g. // @exec: {"waitMs": 3000}');
  }
  const parsed = pragma.validate(value);
  if (!parsed.ok) {
    const details = parsed.errors.map((e) => [e.path, e.message].join(" ")).join(", ");
    throw new Error(`Invalid @exec options (waitMs, management): ${details}`);
  }
  return { code, ...parsed.value };
}
