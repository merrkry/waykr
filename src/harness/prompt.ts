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

const declarations = `// Find and control work. list() gives summaries. execution(id) gives a handle.
declare function list(): Promise<Summary[]>
declare function execution(id: number): Job | ProcessJob
// The child script receives input as a local variable.
declare function spawn(spec: {runtime: "quickjs", code: string, input?: Json}): Promise<Job>

interface Job<T = unknown> {
  id: number
  result(): Promise<T>                 // repeatable, throws on failure or cancellation
  outcome(): Promise<Outcome<T>>       // waits for a terminal status
  next(options?: Budget): Promise<Update>  // shared cursor across scripts, waits up to 1s by default
  observe(options?: Budget & {offset?: number}): Promise<Observation>  // no consumption, default wait 0
  cancel(): Promise<null>              // request cancellation
  release(): Promise<null>             // forget completed work
}

type Outcome<T> =
  | {status: "succeeded", value: T}
  | {status: "failed", error: unknown}
  | {status: "cancelled"}

type Budget = {waitMs?: number, maxBytes?: number}
type Summary = {
  id: number, label: string, kind: "quickjs" | "process", resultAvailable: boolean
  status: "running" | "succeeded" | "failed" | "cancelled"
}
type Update = Summary & {
  chunk: string, eof: boolean, omittedBytes: number, lossy?: true
  exitCode?: number, signal?: string, error?: Json, reference?: Json
}
type Observation = Summary & {
  output?: {data: Uint8Array, start: number, next: number, eof: boolean, reference?: Json}
}

// bash waitMs controls only the initial wait inside the script (default 1000 ms).
// bash consumes the first combined update. chunk holds output (complete) or
// preview (partial). Returning a handle uses a separate cursor.
type Options = {cwd?: string, stdin?: string | Source | {type: "interactive"}}
declare function bash(command: string, options?: Options & {waitMs?: number}):
  Promise<ProcessJob & Update & ({output: string} | {preview: string})>
declare function spawn(spec: Options & {runtime: "process", executable: string, args?: string[]}): Promise<ProcessJob>
declare function write(id: number, text: string): Promise<null>
declare function close(id: number): Promise<null>

interface ProcessJob extends Job<{exitCode: number} | {signal: string}> {
  stdout: Output
  stderr: Output
  combined: Output                     // next() reads both streams in arrival order
}

// Full reads wait for EOF and fail if data is missing or exceeds 1 MiB.
interface Source {
  text(): Promise<string>
  json(): Promise<Json>
  bytes(): Promise<Uint8Array>
}
interface Output extends Source {
  reader(options?: {cursor?: number}): Reader  // independent cursor
}
interface Reader extends AsyncIterable<Uint8Array> {
  readonly cursor: number
  read(options?: Budget): Promise<{status: "data", data: Uint8Array} | {status: "pending" | "eof"}>
}
type Snapshot = Output & {until: number}
type FileSource = Source & {type: "file", path: string}
declare function snapshot(stream: Output): Promise<Snapshot>  // stop at the current end
declare function file(path: string): FileSource
type Json = string | number | boolean | null | Json[] | {[key: string]: Json}

// Show output without changing the script's return value.
declare function text(value: Json): void
declare function image(source: FileSource | Snapshot): void  // image(file("plot.png"))
declare function notify(message: string): void               // note for the next inference`;

export const execDescription = [
  guide,
  "",
  "## Common API",
  "",
  "These TypeScript signatures describe the available globals. Write JavaScript in exec.",
  "",
  "```ts",
  declarations,
  "```",
].join("\n");
