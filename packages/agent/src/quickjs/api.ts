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
    details: `Use one read-only SQLite statement with ? parameters. Results are limited to 1 MiB and 3 seconds. Call history.schema() for tables, the messages view (normalized text across string and block-array content, compactions and sections), and the events_fts full-text index (MATCH + snippet/bm25). Execution notices have role 'notice'. Check list() for live executions before using an ID from history.`,
  },
  {
    names: ["apply_patch"],
    requires: "apply_patch",
    declarations: `declare function apply_patch(patch: string): Promise<string[]> // one section per path. Edit an existing file with Update File.
// *** Begin Patch
// *** Update File: path
// @@
//  context
// -old
// +new
// *** End Patch`,
    details: `Wrap the patch in *** Begin Patch and *** End Patch. Use a space for context, - for removed lines and + for additions. Edit UTF-8 files and return one change summary per file. Updates read up to ${maxPatchFileMiB} MiB per file.
Use *** Add File: path with + lines, *** Delete File: path, or *** Update File: path with one or more @@ hunks in file order.
To atomically replace an existing file's entire contents while preserving permissions, pair *** Delete File: path with *** Add File: path in the same patch.
To rename, put *** Move to: new/path immediately after the Update File line. Add and move destinations must be new.
If context does not match, read the current file before retrying.`,
  },
  {
    names: ["api", "list", "execution", "lookup", "label"],
    declarations: `declare function api(name?: string): Promise<string> // index or details, e.g. api("return")
declare function list(): Promise<Summary[]>
declare function execution(id: number): Job | ProcessJob | BashJob
declare function lookup(label: string): Promise<Job | ProcessJob | BashJob> // unique until release or eviction`,
    details: `Call api() for an index or pass a name such as "Job.content" for its declaration.
Find earlier work with return await list(). The list includes the calling script. Use execution(id) to access a job while it is retained.
Use await lookup("build") to get a handle for a named job. Names are exact, nonblank and at most 256 characters. A queued launch reserves its name. Lookup becomes available after admission. The name stays taken until release or eviction. A handle keeps its original ID even after the name is reused. preview is a short excerpt for display and can repeat.`,
  },
  {
    names: [
      ...members("Job", "id result outcome status cancel release"),
      ...members("Outcome", "status value error"),
    ],
    declarations: `interface Job<T = unknown> {
  id: number
  result(): Promise<T>                 // repeatable, throws on failure or cancellation
  outcome(): Promise<Outcome<T>>
  status(): Promise<Summary>
  readonly content: Content
  cancel(): Promise<null> // children survive
  release(): Promise<null>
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
      ...members("Summary", "id parentId label preview kind streams resultAvailable status"),
    ],
    declarations: `type Summary = {
  id: number, parentId?: number, label?: string, preview: string, kind: "quickjs" | "process", resultAvailable: boolean
  streams?: "merged" | "separate"
  status: "running" | "succeeded" | "failed" | "cancelled"
}`,
    details: `Use await execution(42).status() to inspect one job. Tool output can show a few running children. Find all retained direct children with (await list()).filter(j => j.parentId === 42). The creator's ID stays the same even if its own record expires.
Output may remain unread after a job finishes. A process may also close its output before it exits.`,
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
interface Content<R = {type:"image", source:FileSource | Snapshot | ResultSource}> {
  reader(options?: {cursor?: string | null}): ContentReader<R>
}
interface ContentReader<R> extends AsyncIterable<ContentChunk<R>> {
  readonly cursor: string | null
  read(options?: Budget): Promise<ContentChunk<R>>
}
type ContentChunk<R> = {
  parts: ({type:"text", text:string, lossy?:true, stream?:"stdout" | "stderr"} | {type:"reference", reference:R})[]
  omittedBytes: number
  eof: boolean
}`,
    details: `const r = execution(42).content.reader() starts an independent reader. Each read waits for output or EOF. Use await r.read({waitMs: 0}) to poll. An empty parts array with no gap and eof false means the wait ended without data.
Save r.cursor and pass it to the same job's content.reader({cursor}) to resume. Reads on one reader run in order. Other readers and the model have their own positions.
Separate stdout and stderr are decoded independently and tagged by stream. Their relative order is unspecified. Read up to 256 ordered parts and maxBytes of retained output (default 65536, maximum 1 MiB). Increase maxBytes if a character or reference cannot fit. A lossy text part contains replacements for invalid UTF-8. Use a process byte reader for exact data.`,
  },
  {
    names: [
      "bash",
      "spawn",
      "quickjs",
      "process",
      "connect",
      "exitCode",
      "signal",
      ...members("Options", "stdin cwd label"),
      ...members("ProcessJob", "stdout stderr stdin"),
      ...members("BashJob", "output stdin"),
    ],
    requires: "execution.spawn",
    declarations: `// Await launch, then await job.result() for completion. Child scripts receive input.
declare function spawn(spec: {runtime:"quickjs", code:string, input?:Json, label?:string}): Promise<Job>
type Options = {label?:string, cwd?:string, stdin?:Data | Source | {type:"interactive"}} // default closed. Data or Source sends input then EOF.
declare function spawn(spec: Options & {runtime:"process", executable:string, args?:string[]}): Promise<ProcessJob> // always separate stdout and stderr, no stderr option
declare function bash(command:string, options?:Options): Promise<BashJob>
declare function bash(command:string, options:Options & {stderr:"separate"}): Promise<ProcessJob>
declare function connect(command:string | string[], options?:{label?:string, cwd?:string}): Promise<ProcessJob> // interactive stdin, e.g. const p = await connect(["cmd", ...args])
type Exit = {exitCode:number} | {signal:string}
interface ProcessJob extends Job<Exit> { stdout:Output, stderr:Output, stdin:Sink }
interface BashJob extends Job<Exit> { output:Output, stdin:Sink } // merged stdout + stderr`,
    details: String.raw`Use a command string with Bash or an argument array for direct execution in connect(). Both give separate stdout and stderr. For finite input use bash or spawn. stdin defaults to closed. A string, Uint8Array (up to 1 MiB) or source sends data then EOF. Pass file(path), p.stdout or a snapshot to forward bytes without loading them into JS. An input source can fail after launch. Check await p.outcome().
Each child uses a normal slot. Launches queue if this session is full and may fail with CapacityExceeded if the host is full. A label must be unique while the job is queued or retained.
spawn({runtime:"quickjs", code:"return input + 1", input:4}) launches another script. input is a local variable, also available as arguments[0].`,
  },
  {
    names: ["write", "close", "end", "stdin", "Data", ...members("Sink", "write close end")],
    requires: "write",
    declarations: `type Data = string | Uint8Array
interface Sink { // interactive stdin only, up to 65536 bytes per write
  write(textOrBytes:Data): Promise<null> // UTF-8 text or raw bytes, as is. Include any line endings.
  end(data?:Data): Promise<null> // final write + EOF
  close(): Promise<null>         // repeatable EOF
}`,
    details: String.raw`Use const p = await connect(["cat"]) or request stdin:{type:"interactive"} with bash or spawn. await p.stdin.write("hello\n") waits for queue space. Only the receiver can confirm processing. end(data) submits the last chunk and EOF together. end() and close() may be repeated, including after process exit. Further writes fail. Use execution(id).stdin to continue in another script.`,
  },
  {
    names: [
      "file",
      "snapshot",
      "Json",
      "FileCursor",
      ...members("Source", "text json bytes"),
      ...members("Readable", "reader byteReader textReader lines jsonLines pipeTo"),
      ...members("Output", "type snapshot checkpoint"),
      ...members("Snapshot", "type until eof"),
      ...members("FileSource", "type path"),
      ...members("ResultRef", "type id byteLength"),
      ...members("ResultSource", "type id byteLength"),
      "byteSource",
    ],
    requires: "execution.collect",
    declarations: `type Json = string | number | boolean | null | Json[] | {[key:string]:Json}
interface Source { // full reads wait for EOF, up to 1 MiB
  text(): Promise<string>
  json(): Promise<Json>
  bytes(): Promise<Uint8Array>
}
interface Readable<C = number> extends Source { // each reader starts at byte 0 or a saved cursor
  reader(options?:{cursor?:C}): RecordReader<C>
  byteReader(options?:{cursor?:C}): Reader<Uint8Array,C>
  textReader(options?:{cursor?:C}): Reader<string,C>
  lines(options?:{cursor?:C}): Lines<string,C> // strips LF or CRLF, unlike readLine()
  jsonLines(options?:{cursor?:C}): Lines<Json,C>
  pipeTo(stdin:Sink, options?:{preventClose?:boolean}): Promise<void>
}
interface Output extends Readable {
  readonly type:"output"
  snapshot(): Promise<Snapshot>
  checkpoint(options?:{cursor?:number}): Promise<{text:string, cursor:number, byteLength:number, eof:boolean}>
}
interface Snapshot extends Readable { type:"snapshot", until:number, eof:boolean }
type FileCursor = number | {offset:number, stamp:string}
type FileSource = Readable<FileCursor> & {type:"file",path:string}
type ResultRef = {type:"result",id:number,byteLength?:number}
type ResultSource = Readable & ResultRef
declare function file(path:string): FileSource
declare function byteSource(ref:ResultRef): ResultSource`,
    details: `p.stdout.snapshot() fixes the current byte range without waiting for the process to exit. eof says whether the original stream ended. until may split a UTF-8 character. checkpoint() returns available UTF-8 text and the next complete character boundary. Resume with the returned cursor. Snapshots and cursors do not pin history. Expired bytes raise OutputExpired.
For a file, keep the full cursor. Its stamp detects replacements and common edits between reads. For a script returning binary data, byteSource({type:"result",id}) reads those bytes in pages.
lines() strips LF or CRLF. jsonLines() parses each line before advancing. pipeTo(stdin) forwards from byte zero and closes on successful EOF unless preventClose is true.`,
  },
  {
    names: [
      "Chunk",
      "Wait",
      "TimeoutError",
      ...members("RecordReader", "readLine readUntil readExactly readText readBytes cursor"),
      ...members("Reader", "read cursor"),
      ...members("Lines", "next cursor"),
    ],
    requires: "execution.read",
    declarations: `type Wait = {waitMs?:number}
type Chunk<T> = {status:"data", data:T} | {status:"pending" | "eof"}
// Reuse one reader across frames, e.g. const r = p.stdout.reader()
interface RecordReader<C = number> {
  readonly cursor:C // record timeouts throw TimeoutError and preserve the cursor
  readLine(options?:Wait): Promise<string | null> // keeps LF if present, null at EOF
  readUntil(delimiter:string, options?:Wait): Promise<string | null> // UTF-8 including delimiter. Use text.slice(0, -delimiter.length) for the body.
  readUntil(delimiter:Uint8Array, options?:Wait): Promise<Uint8Array | null> // raw bytes, e.g. readUntil(Uint8Array.of(10))
  readExactly(length:number, options?:Wait): Promise<Uint8Array>
  readText(options?:Budget): Promise<Chunk<string>>
  readBytes(options?:Budget): Promise<Chunk<Uint8Array>>
}
interface Reader<T,C = number> extends RecordReader<C>, AsyncIterable<T> {
  read(options?:Budget): Promise<Chunk<T>>
}
type Lines<T,C> = AsyncIterableIterator<T> & {readonly cursor:C}`,
    details: `const r = p.stdout.reader()
const header = JSON.parse(await r.readLine())
const frame = await r.readExactly(header.bytes)

Each reader starts at byte zero or a saved cursor. Reads on one reader run in order. Only successful reads advance past consumed bytes. Each read is limited to 1 MiB. readUntil includes the delimiter. Pass bytes to read binary records without decoding. At EOF, readLine and readUntil return a final unterminated record once, then null. A snapshot of a live stream leaves incomplete records unread.
readLine, readUntil and readExactly throw TimeoutError on timeout. Short exact reads throw Unexpected EOF. Invalid UTF-8, timeouts and short reads preserve the cursor and buffered data. Use the built-in waitMs to avoid leaving an abandoned read pending.
Chunk reads default to 65536 bytes. They return pending on timeout. Use waitMs:0 to poll. Text waits for a complete UTF-8 character. Increase maxBytes if it cannot fit. textReader() and byteReader() also support for await.`,
  },
  {
    names: ["byteSource"],
    requires: "execution.read",
    lookupOnly: true,
    declarations: `declare function byteSource(ref:{type:"file",path:string}): FileSource
declare function byteSource(ref:{type:"output",id:number,stream:"stdout" | "stderr" | "output"}): Output
declare function byteSource(ref:{type:"snapshot",id:number,stream:"stdout" | "stderr" | "output",until:number,eof:boolean}): Snapshot`,
    details:
      "Use byteSource to restore a descriptor passed as JSON input. A returned source retains its methods through job.result().",
  },
  {
    names: ["image", "ImageInput", "notify"],
    declarations: `type ImageInput = FileSource | Snapshot | ResultRef | Uint8Array | ArrayBuffer | SharedArrayBuffer | ArrayBufferView
declare function image(source:ImageInput): {readonly source:FileSource | Snapshot | ResultSource | Uint8Array} // return {caption, plot:image(file(path))}
declare function notify(message:string): void // wake the model while work continues`,
    details: `image() marks a PNG, JPEG, GIF or WebP for display in a return value. Use image(await p.stdout.snapshot()) for process bytes. Returned references keep their original lifetime. Inline bytes travel with the result. A text-only model receives a description. Images share a 4 MiB batch allowance and a context limit. Resume deferred images with continueWith.
notify("ready") can end an observation early. Queued notifications share 32 KiB per request. Excess notifications are counted as dropped.`,
  },
  {
    names: ["text", "displayImage"],
    lookupOnly: true,
    declarations: `declare function text(value:Json): void
declare function displayImage(source:FileSource | Snapshot | ResultSource): void`,
    details:
      "Emit progress before the script finishes. Use return to publish a reusable value. To return pictures inside an object or array, wrap each one with image().",
  },
  {
    names: ["return"],
    lookupOnly: true,
    declarations: `return {rows, job, plot:image(file("plot.png"))}`,
    details: `Return JSON, binary views, jobs, sources, readers, stdin, MCP replies, images, BigInt, special numbers, dates, maps, sets, regular expressions, errors, URLs, URLSearchParams and headers. Shared objects and cycles survive job.result(). A view publishes only its visible bytes. Complete views share a buffer in the copy. Idle readers resume from their consumed cursor. History can expire. Await pending I/O and nested promises. Functions, symbols and weak collections have no portable value. Returning nothing publishes null.
A returned job by itself displays its output and status. Nested jobs keep their handles. A large result may appear as a preview. Use await execution(id).result() to work with the complete value while retained. The supervisor also limits stored results.`,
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
      "McpReference",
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

const parents = new Map([
  ["processjob", "job"],
  ["bashjob", "job"],
  ["filesource", "readable"],
  ["resultsource", "readable"],
  ["reader", "recordreader"],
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
