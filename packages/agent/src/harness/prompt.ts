import { declarations } from "../quickjs/api.js";
import { mcpDeclarations } from "../quickjs/mcp-guide.js";
import { maxWaitMs } from "./exec.js";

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
    : "Pass the JavaScript body in code. Optional fields are label, waitMs and useReservedSlot.";
  const reserve = raw
    ? 'start with // @exec: {"useReservedSlot":true}'
    : "set useReservedSlot to true";
  return [
    format,
    "Each exec runs an async function body in a fresh QuickJS context without Node.js or timers. Use Bash, Python and JavaScript in any combination. Start independent work together.",
    `Await js() or bash()${mcp ? " or an MCP tool" : ""} to start a job. Await job.result() to get its result. Return useful results for follow-ups.`,
    "Jobs have independent IDs and survive across calls. Pending promises stop when their script returns.",
    ...(!images ? ["This model accepts text only. Describe images in text for this turn."] : []),
    `waitMs (0 to ${maxWaitMs}, default 1000) limits observation. Resume with continueWith. If all slots are busy, ${reserve} to find and cancel jobs. This slot has the same API and a ${reservedSlotTimeoutMs} ms runtime limit. Children queue for normal slots. Timeout cancels queued launches and leaves started jobs running.`,
    "",
    "```ts",
    declarations,
    ...(mcp ? ["", mcpDeclarations] : []),
    "```",
  ].join("\n");
}
