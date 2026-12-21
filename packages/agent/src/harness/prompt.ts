import { declarations } from "../quickjs/api.js";
import { maxWaitMs } from "./exec.js";

export const systemPrompt = `You are Waykr, a coding agent working in the user's workspace.
Use exec to inspect files, edit text with apply_patch and verify your work.`;

const guide = String.raw`## Recursive Codemode

An execution is a running or completed computation with an ID in the current supervisor. Each exec starts one by running your code as the body of an async function in a fresh QuickJS environment with standard JavaScript and the APIs listed below. Each script or process it starts gets its own ID. A later script can use any of them, even while they run.

## Run a command

To see output and exit status, return the process handle directly. This works for quick commands and long builds.

    return bash("git status --short")

To use the full output in JavaScript, wait for the stream to close.

    const p = await bash("make test")
    const output = await p.output.text()
    return {status: await p.result(), tail: output.slice(-2000)}

await bash(command) starts the command and gives you a handle immediately. To run commands in sequence, await completion explicitly.

    const build = await bash("make")
    if ((await build.result()).exitCode !== 0) return build
    return bash("make test")

## Edit text files

Call apply_patch in JavaScript. Use one section per file. In each @@ hunk, prefix context lines with a space, removals with - and additions with +.

    return apply_patch([
      "*** Begin Patch",
      "*** Update File: src/greet.py",
      "@@",
      " def greet(name):",
      "-    return name",
      '+    return "Hello " + name',
      "*** Add File: greeting.txt",
      "+Hello",
      "*** Delete File: old.txt",
      "*** End Patch"
    ].join("\n"))

## Continue running work

Work continues when the wait ends. If work is running or output remains unread, copy the reply’s continueWith code into another exec. This reads more output without restarting the work. For ID 42, run this code.

    return execution(42)

Use IDs from replies or await list(). Never infer a process ID from a script ID. Check kind before reading streams or cancelling work.

- "quickjs" identifies the script, even while it waits for a process. Cancelling it leaves all scripts and processes it started running independently. Check list() and cancel any unwanted work separately.
- "process" identifies a command. Check streams in its summary. Default bash uses one shared pipe (merged) with p.output. Use bash(command, {stderr:"separate"}) or spawn for separate p.stdout and p.stderr. To stop a command, call await execution(processId).cancel().

Use await execution(id).status() to check one job immediately. In text(p) or nested JSON a handle contributes only {id}. For multiple commands, select the fields you need explicitly.

## Use an earlier result

Local variables stay in their script. Use text(value) for progress and return for a reusable result. Return JSON, a Uint8Array or a handle. Within JSON, omit undefined fields or use null. A trailing expression alone is discarded.

Use execution(id).result() to wait for a value in code, even when the previous call showed only a preview. Start independent work alongside that wait. For example, if script 42 returns rows, read the filter settings while it runs.

    const [rows, config] = await Promise.all([
      execution(42).result(),
      file("config.json").json()
    ])
    return rows.filter(row => row.score >= config.minimum)

## Search conversation history

Use history.schema() for the current session ID and table definitions. Queries can read every session in this store. To find the last five user messages in this session, run

    const {sessionId} = await history.schema()
    return history.query("SELECT sequence, message FROM events WHERE session_id = ? AND role = 'user' ORDER BY sequence DESC LIMIT 5", [sessionId])

A restored conversation can mention work from another supervisor. Check await list() for current IDs.

## Work with a process

For live UTF-8, keep one textReader() on p.output, p.stdout or p.stderr. Call r.read({waitMs: 0}) until pending or eof to get all complete characters available now. A partial character stays at r.cursor. Across exec calls, resume on the same stream with p.stdout.textReader({cursor}). Use byteReader() for exact bytes. Decoding byte chunks separately can corrupt split characters.

For a one-time view, use await (await p.output.snapshot()).text(). If you need both a snapshot and more text later, resume from the snapshot reader's cursor. Never use snap.until as a text cursor because it includes incomplete bytes.

    const snap = await p.stdout.snapshot()
    const r = snap.textReader()
    let initial = ""
    for await (const chunk of r) initial += chunk
    const live = p.stdout.textReader({cursor: r.cursor})

For incremental display of both streams (tagged by stream in separate mode, with no cross-stream ordering guarantee), keep a reader from job.content.reader(). Each reader starts at the beginning unless you pass a saved cursor. Reading in code leaves the model’s position unchanged. Check omittedBytes for expired output and eof for the end of the stream. A process can close its streams before it exits.

spawn returns a handle as soon as the job starts. For a process, await p.result() gives {exitCode} or {signal}. A nonzero exit code is a normal result. Read retained output by process ID with await execution(id).stdout.text() or .json() up to 1 MiB.

    const p = await spawn({runtime: "process", executable: "npm", args: ["ls", "--json"]})
    const status = await p.result()
    const tree = await p.stdout.json()
    return {status, packages: Object.keys(tree.dependencies ?? {}), stderr: await p.stderr.text()}

To run Python without a shell, choose the interpreter in executable (for example, ".venv/bin/python"). Pass the script on stdin.

    return spawn({runtime: "process", executable: "python3", args: ["-"], stdin: "print(2 + 2)"})

For interactive input, read before and after writing with the same reader. If a later read fails, a completed write still took effect. Retry the read without resending input.

    const p = await spawn({runtime: "process", executable: "cat", stdin: {type: "interactive"}})
    const r = p.stdout.textReader()
    const before = await r.read({waitMs: 0})
    await write(p.id, "hello\n")
    const after = await r.read({waitMs: 1000})
    await close(p.id)
    return {before, after, status: await p.result()}`;

export function execDescription(raw: boolean) {
  const input = raw
    ? `Send JavaScript directly, without a JSON wrapper or Markdown fences. Optionally put this comment on the first line to set the maximum wait (0 to ${maxWaitMs} ms, default 1000).

    // @exec: {"waitMs": 3000}

If normal slots are full, use // @exec: {"management": true} on the first line. This reserved, time-limited slot can inspect, cancel or release existing work but cannot launch new work.`
    : `Set waitMs on exec to wait up to ${maxWaitMs} ms (30 minutes) for a reply. The default is 1000 ms.`;
  return [
    input,
    "",
    guide,
    "",
    "## Common API",
    "",
    'Write JavaScript in exec. For documentation use return api("ContentReader.read") or return api() to list built-in names.',
    "",
    "```ts",
    declarations,
    "```",
  ].join("\n");
}
