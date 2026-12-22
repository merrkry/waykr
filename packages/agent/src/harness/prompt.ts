import { declarations } from "../quickjs/api.js";
import { maxWaitMs } from "./exec.js";

export const systemPrompt = `You are Waykr, a coding agent working in the user's workspace.
Use exec to inspect the workspace, make changes and verify your work.`;

const guide = `## Recursive Codemode

exec runs an async JavaScript function body in a fresh QuickJS environment. Use Bash, Python and JavaScript in any combination. One shell pipeline or Python script can do the whole job. Each script and process has its own ID, usable across calls.

## Run a command

Return a process handle to see output and exit status.

    return bash("git status --short")

For complete output, wait for EOF.

    const p = await bash("python3 -m pytest -q")
    const output = await p.output.text()
    return {status: await p.result(), tail: output.slice(-2000)}

await bash(command) waits for launch. For sequential commands, await completion.

    const build = await bash("make")
    if ((await build.result()).exitCode !== 0) return build
    return bash("make test")

## Edit text files

apply_patch takes one section per file. In @@ hunks, prefix context with a space, removals with - and additions with +.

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
    ].join("\\n"))

## Continue running work

waitMs limits observation. Work continues and a child may still be starting. Copy the reply’s continueWith code into another exec to resume. This example continues job 42.

    return execution(42)

Get IDs from replies or await list(). Never infer a process ID from a script ID. Check kind before reading or cancelling.

- "quickjs" is a script. Its running children survive cancellation. Cancel unwanted jobs separately.
- "process" is a command. Check streams. Default bash merges both streams into p.output. bash(command, {stderr:"separate"}) and spawn give p.stdout and p.stderr. Stop a command with await execution(processId).cancel().

await execution(id).status() checks one job immediately. In text(p) or nested JSON a handle contributes only {id}.

## Use an earlier result

Use text(value) for progress. Use return for reusable JSON, a Uint8Array or a handle. A trailing expression alone is discarded. In JSON, await promises and omit undefined fields or use null. Locals stay in the script.

execution(id).result() gets the full result even after a preview. Run independent work while waiting for it.

    const [rows, config] = await Promise.all([
      execution(42).result(),
      file("config.json").json()
    ])
    return rows.filter(row => row.score >= config.minimum)

## Search conversation history

history spans sessions. Filter by session ID to find recent user messages.

    const {sessionId} = await history.schema()
    return history.query("SELECT sequence, message FROM events WHERE session_id = ? AND role = 'user' ORDER BY sequence DESC LIMIT 5", [sessionId])

After restoring history, verify IDs with await list().

## Work with a process

For live UTF-8, keep one textReader() per stream. Call r.read({waitMs: 0}) until pending or eof. Resume across calls with the same stream and r.cursor. Use byteReader() for exact bytes. Decoding chunks separately can corrupt split characters.

For output so far, use await (await p.output.snapshot()).text(). To resume, use the reader's cursor. snap.until can fall inside a character.

    const snap = await p.stdout.snapshot()
    const r = snap.textReader()
    let initial = ""
    for await (const chunk of r) initial += chunk
    const live = p.stdout.textReader({cursor: r.cursor})

Use job.content.reader() to read both streams. Separate streams are tagged and can interleave in any order. Each reader starts at the beginning or a saved cursor. Reading in code leaves the model’s position unchanged. Check omittedBytes for expired output and eof for stream closure, which can precede exit.

For a process, await p.result() gives {exitCode} or {signal}, including nonzero exits. Complete reads such as await execution(id).stdout.json() are limited to 1 MiB.

    const p = await spawn({runtime: "process", executable: "npm", args: ["ls", "--json"]})
    const status = await p.result()
    const tree = await p.stdout.json()
    return {status, packages: Object.keys(tree.dependencies ?? {}), stderr: await p.stderr.text()}

To send Python code on stdin, choose an interpreter such as ".venv/bin/python" and pass "-".

    return spawn({runtime: "process", executable: "python3", args: ["-"], stdin: "print(2 + 2)"})

An interactive write queues input. If a later read fails, retry the read without resending input.

    const p = await spawn({runtime: "process", executable: "cat", stdin: {type: "interactive"}})
    const r = p.stdout.textReader()
    const before = await r.read({waitMs: 0})
    await write(p.id, "hello\\n")
    const after = await r.read({waitMs: 1000})
    await close(p.id)
    return {before, after, status: await p.result()}`;

export function execDescription(raw: boolean, reservedSlotTimeoutMs: number) {
  const input = raw
    ? `Send JavaScript directly, without a JSON wrapper or Markdown fences. Optional first line for waitMs (0 to ${maxWaitMs} ms, default 1000).

    // @exec: {"waitMs": 3000}

If normal slots are full, use // @exec: {"useReservedSlot": true} on the first line.`
    : `waitMs ranges from 0 to ${maxWaitMs} ms (default 1000). If normal slots are full, set useReservedSlot to true.`;
  return [
    input,
    `The reserved slot has the same API and a ${reservedSlotTimeoutMs} ms runtime limit independent of waitMs. Use await list() and await execution(id).cancel() to free capacity. bash and spawn need normal slots. Timeout cancels queued launches. Started jobs keep running.`,
    "",
    guide,
    "",
    "## Common API",
    "",
    'For documentation use return api("ContentReader.read") or return api() to list built-in names.',
    "",
    "```ts",
    declarations,
    "```",
  ].join("\n");
}
