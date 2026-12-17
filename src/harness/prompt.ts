import { declarations } from "../quickjs/api.js";

export const systemPrompt = `You are Waykr, a coding agent working in the user's workspace.
Use exec to inspect files and verify your work. Prefer the apply_patch tool for text edits.`;

const guide = String.raw`## Recursive Codemode

An execution is a running or completed computation with an ID in this session. Each exec starts one by running your code as the body of an async function in a fresh QuickJS environment. Each script or process it starts gets its own ID. A later script can use any of them, even while they run.

## Run a command

To see output and exit status, return the process handle directly. This works for quick commands and long builds.

    return bash("git status --short")

To use the full output in JavaScript, wait for the stream to close.

    const p = await bash("make test")
    const output = await p.combined.text()
    return {status: await p.result(), tail: output.slice(-2000)}

await bash(command) waits up to one second by default. Its initial fields stay frozen, even after the command finishes. Return the handle itself to follow a running command.

## Continue running work

If a reply says running, copy its continueWith code into another exec. This reads more output without restarting the work. For ID 42, run this code.

    return execution(42)

Use IDs from replies or await list(). Never infer a process ID from a script ID. Check kind before reading streams or cancelling work.

- "quickjs" identifies the script, even while it waits for bash. Processes it started keep running if you cancel the script.
- "process" identifies a command. Only processes have stdout, stderr and combined. To stop a command, call await execution(processId).cancel().

execution(id) gives a handle with methods and no output field.

Set waitMs on exec to wait up to 30 seconds for a reply. Work continues when the wait ends. QuickJS has no setTimeout, TextDecoder or Node.js APIs.

## Use an earlier result

Local variables stay in their script. Use text(value) for progress and return for a reusable result. Return JSON, a Uint8Array or a handle. Within JSON, omit undefined fields or use null. A trailing expression alone is discarded.

Use execution(id).result() to wait for a value in code, even when the previous call showed only a preview. Start independent work alongside that wait. For example, if script 42 returns rows, read the filter settings while it runs.

    const [rows, config] = await Promise.all([
      execution(42).result(),
      file("config.json").json()
    ])
    return rows.filter(row => row.score >= config.minimum)

## Work with a process

For incremental reads in code, bash gives you the first chunk as p.chunk. For later updates use return await p.next() directly. The update only includes exitCode after a normal process exit.

spawn returns a handle as soon as the job starts. For a process, await p.result() gives {exitCode} or {signal}. A nonzero exit code is a normal result. Read retained output by process ID with await execution(id).stdout.text() or .json() up to 1 MiB.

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

export const patchDescription = `Edit UTF-8 files. Updates read up to 1 MiB per file. Pass patch text directly, without JavaScript, shell commands or Markdown fences. Use paths relative to the working directory or absolute paths.

*** Begin Patch
*** Update File: src/greet.py
@@
 def greet(name):
-    return name
+    return "Hello " + name
*** Add File: greeting.txt
+Hello
*** Delete File: old.txt
*** End Patch

Use one section per file. Each update hunk starts with @@. Prefix unchanged context with a space, removals with - and additions with +. Include enough context to identify the location. Use multiple hunks in file order. To rename while editing, put *** Move to: new/path immediately after the Update File line. Add and move destinations must be new.

Check the result before verifying. If running, use continueWith in exec. On a context mismatch, read the current file and retry.`;
