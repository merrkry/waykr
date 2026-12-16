import { declarations } from "../quickjs/api.js";

export const systemPrompt = `You are Waykr, a coding agent working in the user's workspace.
Use exec to inspect files, make changes and verify your work.`;

const guide = String.raw`Run JavaScript in a fresh QuickJS scope. Supply the body of an async function. You can use await and return. Use the globals below for I/O. QuickJS here has no Node.js APIs or TextDecoder.

## Run a command

    return bash("git status --short")

Returning a handle shows the target's output and status. The outer exec waitMs limits how long you wait for this reply (up to 30 seconds). Work continues after the wait ends. If ID 42 is running, get its next output in a new call.

    return execution(42)

## Use an earlier result

execution(id) works for both scripts and processes, including commands started with bash. Local variables stay in their script. Use an explicit return to share JSON, a Uint8Array or a handle. Omit undefined fields. A trailing expression alone is discarded.

Use execution(id).result() to wait for a value in code, even when the previous call showed only a preview. Start independent work alongside that wait. For example, if script 42 returns rows, read the filter settings while it runs.

    const [rows, config] = await Promise.all([
      execution(42).result(),
      file("config.json").json()
    ])
    return rows.filter(row => row.score >= config.minimum)

## Work with a process

spawn returns a handle once the job starts. For a process p, return p.result() gives only the exit code or signal. A nonzero exit code is a normal result. Keep the whole status object since only one of its fields exists. You can still read retained output by process ID with await execution(id).stdout.text() or .json() up to 1 MiB.

    const p = await spawn({runtime: "process", executable: "npm", args: ["ls", "--json"]})
    const status = await p.result()
    const tree = await p.stdout.json()
    return {status, packages: Object.keys(tree.dependencies ?? {}), stderr: await p.stderr.text()}

For interactive input, start the process with stdin open. Read live output with next() before sending EOF.

    const p = await spawn({runtime: "process", executable: "cat", stdin: {type: "interactive"}})
    await write(p.id, "hello\n")
    const update = await p.next({waitMs: 1000})
    await close(p.id)
    return {chunk: update.chunk, status: await p.result()}`;

export const execDescription = [
  guide,
  "",
  "## Common API",
  "",
  'Write JavaScript in exec. For details and examples, use return api("next") or return api() to list built-in names.',
  "",
  "```ts",
  declarations,
  "```",
].join("\n");
