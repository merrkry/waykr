import { maxPatchFileMiB } from "../patch.js";
import { Effect, Schema } from "effect";
import { binding } from "./backend.js";
import type { Bindings } from "./backend.js";
import {
  callGuide,
  callTypes,
  catalogGuide,
  catalogTypes,
  sourceGuide,
  sourceTypes,
} from "./mcp-guide.js";

function members(owner: string, fields: string) {
  return [owner, ...fields.split(" ").map((field) => owner + "." + field)];
}

interface Topic {
  names: Array<string>;
  requires?: string;
  lookupOnly?: boolean;
  declarations: string;
  details: string;
}

const mcpTopics: Array<Topic> = [
  {
    names: [
      ...members("mcpCatalog", "servers tools search describe"),
      "McpServer",
      "McpTool",
      "McpSearch",
      "CatalogResult",
    ],
    requires: "mcpCatalog.servers",
    declarations: catalogTypes,
    details: catalogGuide,
  },
  {
    names: ["mcp"],
    declarations: callTypes,
    details: callGuide,
  },
  {
    names: [
      "McpJob",
      "McpBlock",
      ...members("McpReply", "json source isError"),
      ...members("CallToolResult", "content structuredContent isError _meta"),
      "McpReference",
      ...members("ReplySource", "type id content"),
      ...members("ReplyRef", "type id"),
      ...members("Attachment", "type id part"),
      ...members("AttachmentRef", "type id part"),
      "byteSource",
      "image",
    ],
    declarations: sourceTypes,
    details: sourceGuide,
  },
];

function topics(mcp: boolean): Array<Topic> {
  const jobTypes = "Job | ProcessJob | BashJob" + (mcp ? " | McpJob" : "");
  return [
    {
      names: [
        "bash",
        "spawn",
        "quickjs",
        "js",
        "process",
        "connect",
        "exitCode",
        "signal",
        ...members("Options", "stdin cwd label"),
        ...members("ProcessJob", "stdout stderr stdin"),
        ...members("BashJob", "output stdin"),
      ],
      requires: "execution.spawn",
      declarations: `declare function js(code:string, options?:{input?:Json,label?:string}): Promise<Job> // child script receives input
declare function spawn(spec: {runtime:"quickjs", code:string, input?:Json, label?:string}): Promise<Job>
type Options = {label?:string, cwd?:string, stdin?:Data | Source | {type:"interactive"}} // default closed. Data or Source sends input then EOF.
declare function spawn(spec: Options & {runtime:"process", executable:string, args?:string[]}): Promise<ProcessJob>
declare function bash(command:string, options?:Options): Promise<BashJob>
declare function bash(command:string, options:Options & {stderr:"separate"}): Promise<ProcessJob>
declare function connect(command:string | string[], options?:{label?:string, cwd?:string}): Promise<ProcessJob> // interactive stdin
type Exit = {exitCode:number} | {signal:string} // Check exitCode or signal even when the job succeeded.
interface ProcessJob extends Job<Exit & {stdout:Output, stderr:Output}> { stdout:Output, stderr:Output, stdin:Sink }
interface BashJob extends Job<Exit & {output:Output}> { output:Output, stdin:Sink } // merged stdout + stderr. Read with await job.output.text()`,
      details: String.raw`Use a command string with Bash or an argument array for direct execution in connect(). Both give separate stdout and stderr. For finite input use bash or spawn. stdin defaults to closed. A string, Uint8Array (up to 1 MiB) or source sends data then EOF. Pass file(path), p.stdout or a snapshot to forward bytes without loading them into JS. An input source can fail after launch. Check await p.outcome().
Each job kind has its own concurrency limit. Launches queue if their session limit is reached and may fail with CapacityExceeded if the host is full. A label must be unique while the job is queued or retained.
spawn({runtime:"quickjs", code:"return input + 1", input:4}) launches another script. input is a local variable, also available as arguments[0].`,
    },
    {
      names: [
        ...members(
          "Job",
          "id result outcome status children observe publication publications cancel release",
        ),
        ...members("Outcome", "status value error"),
      ],
      declarations: `interface Job<T = unknown, R = ImageReference> {
  id: number
  result(): Promise<T> // repeatable, throws on failure or cancellation
  outcome(): Promise<Outcome<T>>
  status(): Promise<Summary>
  children(): Promise<Summary[]> // retained direct children, including completed jobs
  observe(): object
  publication(label:string): Promise<Publication>
  publications(after?:number): Promise<Publication[]> // page after a publication number
  readonly content: Content<R>
  cancel(options?:{recursive?:boolean}): Promise<null> // children survive by default
  release(): Promise<null> // discard completed work for everyone
}

type Outcome<T> =
  | {status: "succeeded", value: T}
  | {status: "failed", error: unknown}
  | {status: "cancelled"}`,
      details: `A script delivers its final return value, or null if omitted. Published snapshots are separate. Process results include exitCode or signal and readable output references.
Return job.observe() directly to show output, status and result. A nested job handle stays a handle.
Use await execution(42).outcome() to inspect failure or cancellation as data. Both result() and outcome() reject for the calling script or an expired result.
cancel() requests cancellation. Pass {recursive:true} to include running descendants, even after this job finishes. Wait for outcome() before release(). Releasing completed work discards its result, output and publications for everyone.`,
    },
    {
      names: ["list", "execution", "lookup", "label"],
      declarations: `declare function list(): Promise<Summary[]>
declare function execution(id: number): ${jobTypes}
declare function lookup(label: string): Promise<${jobTypes}> // unique until release or eviction`,
      details: `Find earlier work with return await list(). The list includes the calling script. Use execution(id) to access a job while it is retained.
Use await lookup("build") to get a handle for a named job. Names are exact, nonblank and at most 256 characters. A queued launch reserves its name. Lookup becomes available after admission. The name stays taken until release or eviction. A handle keeps its original ID even after the name is reused. preview is a short excerpt for display and can repeat.`,
    },
    {
      names: [
        "list",
        "Job.status",
        ...members("Summary", "id parentId label preview kind streams resultAvailable status"),
        ...(mcp ? ["Summary.server", "Summary.tool"] : []),
      ],
      declarations: `type Summary = {
  id: number, parentId?: number, label?: string, preview: string, resultAvailable: boolean
  kind: "quickjs" | "process"${mcp ? ' | "mcp", server?:string, tool?:string' : ""}
  streams?: "merged" | "separate"
  status: "running" | "succeeded" | "failed" | "cancelled"
}`,
      details: `Use await execution(42).status() to inspect one job. Tool output can show a few running children. Find all retained direct children with await execution(42).children(). The creator's ID stays the same even if its own record expires.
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
type ImageReference = {type:"image", source:FileSource | Snapshot | ResultSource}
interface Content<R = ImageReference> { // each reader has its own cursor, independent of model output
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
        "file",
        "Json",
        "FileCursor",
        ...members("Source", "text json bytes"),
        ...members("Readable", "byteReader textReader"),
        ...members("Output", "type bytesSnapshot"),
        ...members("Snapshot", "type until eof"),
        ...members("FileSource", "type path"),
        ...members("ResultRef", "type id byteLength"),
        ...members("ResultSource", "type id byteLength"),
        "byteSource",
      ],
      requires: "execution.collect",
      declarations: `type Json = string | number | boolean | null | Json[] | {[key:string]:Json}
interface Source { // whole source, up to 1 MiB
  text(): Promise<string>
  json(): Promise<Json>
  bytes(): Promise<Uint8Array>
}
interface Readable<C = number> extends Source { // independent readers start at byte 0 or a saved cursor
  byteReader(options?:{cursor?:C}): Reader<Uint8Array,C>
  textReader(options?:{cursor?:C}): Reader<string,C>
}
interface Output extends Readable { // text(), bytes() and json() wait for EOF
  readonly type:"output"
  bytesSnapshot(): Promise<Snapshot> // fixed range for images or stdin, without waiting for EOF
}
interface Snapshot extends Readable { type:"snapshot", until:number, eof:boolean }
type FileCursor = number | {offset:number, stamp:string}
type FileSource = Readable<FileCursor> & {type:"file",path:string}
type ResultRef = {type:"result",id:number,byteLength?:number}
type ResultSource = Readable & ResultRef
declare function file(path:string): FileSource
declare function byteSource(ref:ResultRef): ResultSource`,
      details: `Use a reader for incremental output. A snapshot holds a range of bytes from the start of the stream. Its end may split a UTF-8 character. Snapshots and cursors do not pin history.
For a file, keep the full cursor. Its stamp detects replacements and common edits between reads. For a script returning binary data, byteSource({type:"result",id}) reads those bytes in pages.`,
    },
    {
      names: members("Reader", "read cursor"),
      requires: "execution.read",
      declarations: `interface Reader<T,C = number> extends AsyncIterable<T> {
  readonly cursor:C // position after the last successful read
  read(options?:Budget): Promise<{status:"data",data:T} | {status:"pending" | "eof"}> // waits by default, waitMs:0 polls
}`,
      details: `Each read returns up to maxBytes (default 65536, maximum 1 MiB). Chunks can split or combine messages. Text reads return complete UTF-8 characters. Invalid UTF-8 throws. A failed read or timeout leaves the cursor unchanged. Resume on the same source with the saved cursor.`,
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
        "publish",
        "Job.publication",
        "Job.publications",
        "PublicationRef",
        ...members("Publication", "id publication format label byteLength value"),
        "byteSource",
      ],
      requires: "execution.publish",
      declarations: `type PublicationRef = {type:"publication", id:number, publication:number, label?:string, format:"json"|"bytes", byteLength:number}
interface Publication extends Readable, PublicationRef { value(): Promise<Json | Uint8Array> }
declare function publish(value:Json | Uint8Array, label?:string): Promise<Publication> // snapshot for other scripts immediately, without showing the data
declare function byteSource(ref:PublicationRef): Publication`,
      details: `Use await ref.value() for a private copy or pass ref as stdin. Publishing is silent and uses the per-result size limit.
publications(after) returns up to 128 retained snapshots after the given publication number. Labels are unique per job while retained. Lookup fails immediately if missing. Snapshots survive failure and cancellation until history eviction or job release.`,
    },
    {
      names: ["image", "ImageInput", "notify", "text"],
      declarations: `type ImageInput = FileSource | Snapshot | ResultRef | PublicationRef | Uint8Array | ArrayBuffer | SharedArrayBuffer | ArrayBufferView
declare function image(source:ImageInput): {readonly source:FileSource | Snapshot | ResultSource | Publication | Uint8Array} // return {caption, plot:image(file(path))}
declare function text(value:Json): void // stream progress to job.content
declare function notify(message:string): void // end the current wait early and queue a notice for the next request`,
      details: `image() marks a PNG, JPEG, GIF or WebP for display in a return value. Use image(await p.stdout.bytesSnapshot()) for process bytes. Returned references keep their original lifetime. Inline bytes travel with the result. Text-only models cannot display images. Images share a 4 MiB batch allowance and a context limit. Resume deferred images with continueWith.
notify("ready") can end an observation early. Queued notifications share 32 KiB per request. Excess notifications are counted as dropped.`,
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
      details: `Wrap the patch in *** Begin Patch and *** End Patch. Use a space for context, - for removed lines and + for additions. Edit UTF-8 files and return one change summary per file. Local updates read up to ${maxPatchFileMiB} MiB per file. Other environments may impose different limits.
Use *** Add File: path with + lines, *** Delete File: path, or *** Update File: path with one or more @@ hunks in file order.
To rename, put *** Move to: new/path immediately after the Update File line. Add and move destinations must be new.
If context does not match, read the current file before retrying.`,
    },
    {
      names: members("history", "schema query"),
      requires: "history.query",
      declarations: `// Read-only SQLite across sessions. schema() describes sessions, events and content blocks.
declare const history: {
  schema(): Promise<{sessionId: string, sql: string}>
  query(sql: string, params?: (string | number | null)[]): Promise<Record<string, Json>[]>
}`,
      details: `Use one read-only SQLite statement with ? parameters. Results are limited to 1 MiB and 3 seconds. Use history.schema() for the current session ID, columns and block types.
const {sessionId} = await history.schema()
return history.query("SELECT sequence, role, text FROM events JOIN blocks USING (session_id, sequence) WHERE session_id=? AND text LIKE ? ORDER BY sequence, block_index", [sessionId, "%deploy%"])

Execution notices have role 'notice'. Check list() for live executions before using an ID from history.`,
    },
    {
      names: ["api"],
      declarations: `declare function api(name?:string): Promise<string>`,
      details:
        'Call api() for an index or pass a name such as "Job.content" for its declaration and examples.',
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
      names: ["displayImage"],
      lookupOnly: true,
      declarations: `declare function displayImage(source:FileSource | Snapshot | ResultSource): void`,
      details:
        "Emit progress before the script finishes. To return pictures inside an object or array, wrap each one with image().",
    },
    {
      names: ["return"],
      lookupOnly: true,
      declarations: `return {rows, job, plot:image(file("plot.png"))}`,
      details: `Return JSON, binary views, jobs, sources, readers, stdin,${mcp ? " MCP replies," : ""} images, BigInt, special numbers, dates, maps, sets, regular expressions, errors, URLs, URLSearchParams and headers. Shared objects and cycles survive job.result(). A returned view includes only its visible bytes. Complete views share a buffer in the copy. Idle readers resume from their consumed cursor. History can expire. Await pending I/O and nested promises. Functions, symbols and weak collections have no portable value. Omitting return gives a final result of null.
Returning a job anywhere keeps its handle. Return job.observe() directly to show its output, status and result within the observation budget. A large result may appear as a preview. Use await execution(id).result() to work with the complete value while retained. The supervisor also limits stored results.`,
    },
    {
      names: ["useReservedSlot"],
      lookupOnly: true,
      declarations: "useReservedSlot",
      details:
        "The reserved slot runs a short exec with the usual API. Children queue for normal slots. Timeout cancels queued launches and leaves started jobs running.",
    },
    ...(mcp ? mcpTopics : []),
  ];
}

const local = topics(false);
const withMcp = topics(true);

export function declarations(mcp: boolean) {
  return (mcp ? withMcp : local)
    .flatMap((topic) => (topic.lookupOnly ? [] : [topic.declarations]))
    .join("\n\n");
}

const parents = new Map([
  ["processjob", "job"],
  ["bashjob", "job"],
  ["mcpjob", "job"],
  ["filesource", "readable"],
  ["resultsource", "readable"],
  ["readable", "source"],
  ["output", "readable"],
  ["snapshot", "readable"],
  ["publication", "readable"],
  ["replysource", "readable"],
  ["attachment", "readable"],
]);

function documentation(bindings: Bindings, query: string) {
  const available = (Object.hasOwn(bindings, "mcp.call") ? withMcp : local).filter(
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
