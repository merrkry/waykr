import { maxPatchFileMiB } from "../patch.js";
import { Effect, Schema } from "effect";
import { binding } from "./backend.js";
import type { Bindings } from "./backend.js";
import { callGuide, catalogDetails, catalogGuide, sourceGuide } from "./mcp-guide.js";

function members(owner: string, fields: string) {
  return [owner, ...fields.split(" ").map((field) => owner + "." + field)];
}

const topics = [
  {
    names: members("history", "schema query"),
    requires: "history.query",
    declarations: `// Read conversations across all sessions in this store.
declare const history: {
  schema(): Promise<{sessionId: string, sql: string}>
  query(sql: string, params?: (string | number | null)[]): Promise<Record<string, Json>[]>
}`,
    details: `Use one read-only SQLite statement with ? parameters. Results are limited to 1 MiB and 3 seconds. Use json_extract(message, '$.content') for message content. Execution notices have role 'notice'. Check list() for live executions before using an ID from history.`,
  },
  {
    names: ["apply_patch"],
    requires: "apply_patch",
    declarations: `declare function apply_patch(patch: string): Promise<string[]>`,
    details: `Edit UTF-8 files and return one change summary per file. Updates read up to ${maxPatchFileMiB} MiB per file.
Use *** Add File: path with + lines, *** Delete File: path, or *** Update File: path with one or more @@ hunks in file order.
To rename, put *** Move to: new/path immediately after the Update File line. Add and move destinations must be new.
If context does not match, read the current file before retrying.`,
  },
  {
    names: ["api", "list", "execution"],
    declarations: `declare function api(name?: string): Promise<string>
// Find and control work. list() gives summaries. execution(id) gives a handle.
declare function list(): Promise<Summary[]>
declare function execution(id: number): Job | ProcessJob | BashJob`,
    details: `Call api() for an index or pass a name such as "Job.content" for its declaration.
Find earlier work with return await list(). The list includes the calling script. Use execution(id) to access a job while it is retained.`,
  },
  {
    names: [
      ...members("Job", "id result outcome status cancel release"),
      ...members("Outcome", "status value error"),
    ],
    declarations: `interface Job<T = unknown> {
  id: number
  result(): Promise<T>                 // repeatable, throws on failure or cancellation
  outcome(): Promise<Outcome<T>>       // waits for a terminal status
  status(): Promise<Summary>           // immediate, leaves output untouched
  readonly content: Content
  cancel(): Promise<null>              // request cancellation
  release(): Promise<null>             // forget completed work
}

type Outcome<T> =
  | {status: "succeeded", value: T}
  | {status: "failed", error: unknown}
  | {status: "cancelled"}`,
    details: `A script returns its published value, including a handle if it returned one. A process delivers {exitCode} or {signal}, including nonzero exits. Output remains separate.
Use await execution(42).outcome() to inspect failure or cancellation as data. Both result() and outcome() reject for the calling script or an expired result.
cancel() requests cancellation. Wait for outcome() before release(). Releasing completed work discards its result and output for everyone.`,
  },
  {
    names: [
      "list",
      "Job.status",
      ...members("Summary", "id label kind streams resultAvailable status"),
    ],
    declarations: `type Summary = {
  id: number, label: string, kind: "quickjs" | "process", resultAvailable: boolean
  streams?: "merged" | "separate"
  status: "running" | "succeeded" | "failed" | "cancelled"
}`,
    details: `Use await execution(42).status() to inspect one job. Output may remain unread after a job finishes. A process may also close its output before it exits.`,
  },
  {
    names: [
      "Job.content",
      ...members("Content", "reader"),
      ...members("ContentReader", "cursor read"),
      ...members("Budget", "waitMs maxBytes"),
      ...members("ContentChunk", "parts omittedBytes eof"),
      "lossy",
    ],
    declarations: `type Budget = {waitMs?: number, maxBytes?: number}
interface Content {
  reader(options?: {cursor?: string | null}): ContentReader
}
interface ContentReader {
  readonly cursor: string | null
  read(options?: Budget): Promise<ContentChunk>
}
type ContentChunk = {
  parts: ({type: "text", text: string, lossy?: true, stream?: "stdout" | "stderr"} | {type: "reference", reference: Json})[]
  omittedBytes: number  // expired history skipped before these parts
  eof: boolean          // end of output, independent of job status
}`,
    details: `const r = execution(42).content.reader() starts an independent reader. Each read waits for output or EOF. Use await r.read({waitMs: 0}) to poll. An empty parts array with no gap and eof false means the wait ended without data.
Save r.cursor and pass it to the same job's content.reader({cursor}) to resume. Reads on one reader run in order. Other readers and the model have their own positions.
Separate stdout and stderr are decoded independently and tagged by stream. Their relative order is unspecified. Read up to 256 ordered parts and maxBytes of retained output (default 65536, maximum 1 MiB). Increase maxBytes if a character or reference cannot fit. A lossy text part contains replacements for invalid UTF-8. Use a process byte reader for exact data.`,
  },
  {
    names: [
      "bash",
      "spawn",
      "process",
      "quickjs",
      "write",
      "close",
      "exitCode",
      "signal",
      ...members("Options", "stdin cwd"),
      ...members("ProcessJob", "stdout stderr"),
      ...members("BashJob", "output"),
    ],
    requires: "execution.spawn",
    declarations: `// The child script receives input as a local variable. If shadowed, use arguments[0].
declare function spawn(spec: {runtime: "quickjs", code: string, input?: Json}): Promise<Job>
// Children use normal slots. Return a handle to display output and exit status.
type Options = {cwd?: string, stdin?: string | Source | {type: "interactive"}}
declare function bash(command: string, options: Options & {stderr: "separate"}): Promise<ProcessJob>
declare function bash(command: string, options?: Options): Promise<BashJob>
declare function spawn(spec: Options & {runtime: "process", executable: string, args?: string[]}): Promise<ProcessJob>
declare function write(id: number, text: string): Promise<null>
declare function close(id: number): Promise<null>

interface ProcessJob extends Job<{exitCode: number} | {signal: string}> {
  stdout: Output
  stderr: Output
}
interface BashJob extends Job<{exitCode: number} | {signal: string}> {
  output: Output                       // stdout and stderr share a pipe
}`,
    details: String.raw`bash and spawn queue when this session is full. If other sessions fill the host, a launch can fail with CapacityExceeded.
spawn starts a job without reading output. Use await spawn({runtime: "quickjs", code: "return input + 1", input: 4}) to launch another script.
For a process, stdin defaults to closed. A string or Source sends data then EOF. A source can fail after launch. Check await p.outcome() for input errors.
With stdin: {type: "interactive"}, use await write(p.id, "hello\n") then await close(p.id). Each write accepts up to 65536 UTF-8 bytes and waits for queue space. Only the receiving program can confirm that it processed the data.
Use bash(command, {stderr:"separate"}) or spawn for separate stdout and stderr. Use await p.stdout.json() for complete JSON. For sequential commands, await p.result() and check its exitCode before launching the next command. Use p.content.reader() for incremental output.`,
  },
  {
    names: [
      "file",
      "snapshot",
      "Json",
      ...members("Source", "text json bytes"),
      ...members("Readable", "byteReader textReader"),
      ...members("Output", "type snapshot"),
      ...members("Reader", "read cursor"),
      ...members("Snapshot", "type until eof"),
      ...members("FileSource", "type path"),
    ],
    requires: "execution.collect",
    declarations: `// Full reads wait for EOF and fail if data is missing or exceeds 1 MiB.
interface Source {
  text(): Promise<string>
  json(): Promise<Json>
  bytes(): Promise<Uint8Array>
}
interface Readable extends Source {
  byteReader(options?: {cursor?: number}): Reader<Uint8Array>
  textReader(options?: {cursor?: number}): Reader<string>  // strict UTF-8
}
interface Output extends Readable {
  readonly type: "output"
  snapshot(): Promise<Snapshot>  // fixed byte range up to the current end
}
interface Reader<T> extends AsyncIterable<T> {
  readonly cursor: number
  read(options?: Budget): Promise<{status: "data", data: T} | {status: "pending" | "eof"}>
}
interface Snapshot extends Readable {
  readonly type: "snapshot"
  readonly until: number  // exclusive byte offset, possibly inside a UTF-8 character
  readonly eof: boolean  // original stream was closed at capture
}
type FileSource = Source & {type: "file", path: string}
declare function file(path: string): FileSource
type Json = string | number | boolean | null | Json[] | {[key: string]: Json}`,
    details: `Use await file("config.json").json() or await p.stdout.text() for complete data. Use await (await p.stdout.snapshot()).text() for data so far. Snapshots keep all bytes. Text reads omit an incomplete trailing character only when captured before EOF. A snapshot does not prevent history expiry.
Use p.stdout.textReader() for live UTF-8 and p.stdout.byteReader() for exact bytes. Each reader starts at byte 0. Text waits for a complete character and throws on invalid UTF-8. Increase maxBytes if the first character cannot fit. await r.read() waits for data or EOF. Pass {waitMs: 0} to get pending immediately if no data is ready. Reuse the reader for repeated reads. To continue from a snapshot, read it to EOF with const r = snapshot.textReader() and resume with p.stdout.textReader({cursor: r.cursor}). Using snapshot.until instead can skip part of a character. Only data advances the byte cursor. Reads on one reader run in order. Expired bytes raise OutputExpired.`,
  },
  {
    names: ["byteSource"],
    requires: "execution.read",
    lookupOnly: true,
    declarations: `declare function byteSource(ref: {type: "file", path: string} | {type: "result", id: number}): Source
declare function byteSource(ref: {type: "output", id: number, stream: "stdout" | "stderr" | "output"}): Output
declare function byteSource(ref: {type: "snapshot", id: number, stream: "stdout" | "stderr" | "output", until: number, eof: boolean}): Snapshot`,
    details:
      "byteSource(ref) restores methods on a source descriptor passed through JSON. A result reference requires a script returning bytes. For a process use its output streams.",
  },
  {
    names: ["text", "image", "notify"],
    declarations: `// Show output without changing the script's return value.
declare function text(value: Json): void
declare function image(source: FileSource | Snapshot): void  // image(file("plot.png"))
declare function notify(message: string): void               // note for the next inference`,
    details: `text(value) emits a string or JSON. image(await p.stdout.snapshot()) displays image bytes from a process. If images exceed the batch budget, use continueWith to read the remaining output. notify("ready") can end an observation early while the script keeps running. Queued notices share 32 KiB per request. Excess notices are counted as dropped.`,
  },
  {
    names: members("mcpCatalog", "servers tools search describe"),
    requires: "mcpCatalog.servers",
    lookupOnly: true,
    declarations: catalogGuide,
    details: catalogDetails,
  },
  {
    names: ["mcp"],
    requires: "mcp.call",
    lookupOnly: true,
    declarations: callGuide,
    details:
      'Use mcpCatalog.search("what you need") to find tools and mcpCatalog.describe(server, tool) for input schemas.',
  },
  {
    names: [
      ...members("McpReply", "json source isError"),
      ...members("CallToolResult", "content structuredContent isError _meta"),
      ...members("ReplySource", "type id attachment content"),
      ...members("ReplyRef", "type id attachment"),
      ...members("Attachment", "type id attachment part"),
      ...members("AttachmentRef", "type id attachment part"),
      "byteSource",
      "image",
    ],
    requires: "mcp.call",
    lookupOnly: true,
    declarations: sourceGuide,
    details: "",
  },
];

export const declarations = topics
  .flatMap((topic) => (topic.lookupOnly ? [] : [topic.declarations]))
  .join("\n\n");

export const discoveryGuide = `## MCP tool discovery

${catalogGuide} Use api("mcpCatalog") for result fields, paging and refresh options.

${callGuide}`;

const parents = new Map([
  ["processjob", "job"],
  ["bashjob", "job"],
  ["filesource", "source"],
  ["readable", "source"],
  ["output", "readable"],
  ["snapshot", "readable"],
  ["replysource", "readable"],
  ["attachment", "readable"],
]);

function documentation(bindings: Bindings, query: string) {
  const available = topics.filter(
    (topic) => !topic.requires || Object.hasOwn(bindings, topic.requires),
  );
  const names = new Set(available.flatMap((topic) => topic.names));
  const index = [...names]
    .filter((name) => !name.includes("."))
    .sort()
    .join(", ");
  if (!query) {
    return index;
  }
  const requested = query.replace(/\(\)$/, "");
  const key = requested.toLowerCase();
  const matches = (key: string) =>
    available.filter((topic) => topic.names.some((name) => name.toLowerCase() === key));
  let found = matches(key);
  const dot = key.indexOf(".");
  if (dot > 0) {
    let owner = key.slice(0, dot);
    while (!found.length && matches(owner).length) {
      const parent = parents.get(owner);
      if (!parent) {
        break;
      }
      owner = parent;
      found = matches(owner + key.slice(dot));
    }
  } else if (!names.has(requested)) {
    // A type like Reader and a method like reader() can differ only by case.
    const choices = [...names].filter((name) => name.toLowerCase().endsWith("." + key));
    if (choices.length > 1) {
      return "Choose one of these qualified names.\n" + choices.join(", ");
    }
    if (choices[0]) {
      found = matches(choices[0].toLowerCase());
    }
  }
  if (!found.length) {
    return "No matching built-in. Try one of these names.\n" + index;
  }
  return found
    .flatMap((t) => [t.declarations, t.details])
    .filter(Boolean)
    .join("\n\n");
}

export function withApi(bindings: Bindings): Bindings {
  return {
    ...bindings,
    api: binding(
      Schema.Tuple([Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1200)))]),
      ([query = ""]) => Effect.succeed(documentation(bindings, query.trim())),
    ),
  };
}
