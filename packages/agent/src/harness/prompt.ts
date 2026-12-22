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
  const follow = raw
    ? 'To wait longer on a running job, set waitMs on the outer exec call:\n    // @exec: {"waitMs":30000}\n    return execution(42)'
    : 'To wait longer on a running job, set waitMs on the outer exec call: {"code":"return execution(42)","waitMs":30000}.';
  return [
    format,
    "Each exec runs an async function body in a fresh QuickJS context without Node.js or timers. Use Bash, Python and JavaScript in any combination. Read workspace files directly with file(path).text() or file(path).json() without starting a shell. Start independent work together. Jobs survive across calls.",
    "Return native values directly, including maps, sets, binary data and image(source). A returned job shows its output and status. Return intermediate data for later scripts. They can reuse the full result even if the preview is clipped.",
    "",
    "    const [rows, config] = await Promise.all([",
    "      execution(42).result(),",
    '      file("config.json").json()',
    "    ])",
    "    const selected = rows.filter(row => row.score >= config.minimum)",
    "    return {selected, count: selected.length}",
    "",
    'For work that must continue after you reply, let exec keep running or use const job = await spawn({runtime:"quickjs", code}) and save job.id. Pending promises cannot resume after the script returns.',
    "",
    "Every process started inside a script has its own ID, including connect(). On interruption, use list() and act in the same exec. You can read a process from the beginning even while another script reads it. Use checkpoint() for live text. A raw byte read may consume part of a UTF-8 character.",
    "",
    '    const jobs = (await list()).filter(j => j.kind === "process")',
    "    if (jobs.length !== 1) return jobs",
    "    const [job] = jobs, p = execution(job.id)",
    '    const out = job.streams === "merged" ? p.output : p.stdout',
    "    const mark = await out.checkpoint() // byteLength includes partial UTF-8",
    "    return mark // resume with out.reader({cursor: mark.cursor}) at a character boundary",
    "",
    "Match the receiving program's input format. Send text fields as is. Use JSON.stringify only when it expects JSON.",
    "",
    '    const child = await connect(["sort", "-n"])',
    String.raw`    for (const n of [10, 2]) await child.stdin.write(String(n) + "\n")`,
    "    await child.stdin.end()",
    "    const reader = child.stdout.reader()",
    String.raw`    return await reader.readLine() // "2\n"`,
    "",
    ...(!images ? ["This model accepts text only. Describe images in text for this turn."] : []),
    `waitMs (0 to ${maxWaitMs}, default 1000 adapting up to 5000) limits observation. Resume with continueWith. ${follow} If all slots are busy, ${reserve} to find and cancel jobs. This slot has the same API and a ${reservedSlotTimeoutMs} ms runtime limit. Children queue for normal slots. Timeout cancels queued launches and leaves started jobs running.`,
    "",
    "```ts",
    declarations,
    ...(mcp ? ["", mcpDeclarations] : []),
    "```",
  ].join("\n");
}
