import { declarations } from "../quickjs/api.js";
import { defaultWaitMs, maxWaitMs } from "./exec.js";

export const systemPrompt = `You are Waykr, a coding agent working in the user's workspace.
Use exec to inspect the workspace, make changes and verify your work.`;

interface Options {
  raw: boolean;
  reservedSlotTimeoutMs: number;
  mcp: boolean;
  images: boolean;
}

export function execDescription({ raw, reservedSlotTimeoutMs, mcp, images }: Options) {
  const format = raw
    ? 'Send JavaScript directly. Optional first line\n    // @exec: {"label":"report","waitMs":3000}'
    : "Pass JavaScript in code. Optional fields are label, waitMs and useReservedSlot.";
  const reserve = raw
    ? 'start with // @exec: {"useReservedSlot":true}'
    : "set useReservedSlot to true";
  return [
    format,
    "Each exec runs an async function body in a fresh QuickJS context without Node.js or timers. Use bash() for shell commands and spawn() for executables such as python3.",
    "",
    `Every exec is a job. Await js(), bash(), spawn()${mcp ? ", connect() or mcp()" : " or connect()"} to start a child job. Await job.result() for completion. Start independent work together. When a script returns, pending promises stop but started jobs continue across calls and turns.`,
    `waitMs (0 to ${maxWaitMs}, default ${defaultWaitMs}) limits how long you observe a job. The program keeps running, including code after await. Run the returned continueWith snippet in another exec to see more.`,
    `If slots are full, ${reserve} to list or cancel jobs (runtime limit ${reservedSlotTimeoutMs} ms).`,
    "",
    "Find earlier jobs with await list(), await lookup(label) or await parent.children(). Use await execution(id).result() to wait for or reuse a retained result, even if you saw only a preview.",
    "Return structured data for later scripts. Job handles, sources and idle readers keep their methods through result(). Return job for its handle or return job.observe() directly to show its output, status and result.",
    "This example combines job 1's result with a new read.",
    "```js",
    'const [previous, current] = await Promise.all([execution(1).result(), file("config.json").json()])',
    "return {previous, current}",
    "```",
    "",
    ...(!images ? ["This model accepts text only. Describe images in text."] : []),
    'Use api() for an index or api(name) for details and examples, e.g. return api("Job.content").',
    "```ts",
    declarations(mcp),
    "```",
  ].join("\n");
}
