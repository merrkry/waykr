# Codemode prototype

This guide covers the runnable prototype. A script currently ends with its round. The [supervisor design](recursive-code-mode.md) gives the script itself a reusable execution identity.

Each call to `execute` runs an async JavaScript function body in a fresh QuickJS worker. The [prototype session](../src/codemode/session.ts) owns the commands and image reads started by these scripts. Bash and file access use the host's permissions. Run trusted scripts only.

## Start work and recover it

```js
const build = await bash("npm run build", { cwd: "app", yieldMs: 200 });
if (build.status === "running") return { id: build.id, preview: build.preview };
return build;
```

Every operation has a numeric ID, even when it finishes immediately. Use `await list()` to find IDs, labels and statuses after a failed script or a clipped response. In a later round, `await poll(id)` checks immediately and `await wait(id, { yieldMs: 500 })` allows up to another half second. Neither consumes any output. After `await cancel(id)`, cleanup may still be running. Use `wait` to check for completion.

A process can be `running`, `succeeded`, `failed` or `cancelled`. A successful operation reports an `exitCode` or a terminating `signal`. Check for `exitCode === 0` before assuming the command succeeded. A launch or I/O failure carries an `error` message.

The host sets `waitMs` for the whole round (default 1,000 ms from the first wait). A call can shorten that deadline for itself. Once the budget runs out, scripts can still start work and fetch ready results. Aborting the host's `steer` signal ends current and subsequent waits in the round. The independent script deadline (`timeoutMs`, default 5,000 ms) includes time spent in tools. Commands can survive either deadline.

The prototype uses explicit cancellation. Finishing a script or cancelling a waiting command leaves other registered commands running. Closing the session stops its remaining commands.

## Use output as data

```js
const p = await bash("git ls-files -z");
const count = await bash("tr -cd '\\0' | wc -c", { stdin: p.stdout });
return count;
```

Bash returns descriptors for `stdout` and `stderr`. A new consumer reads from byte zero, follows new output and closes its stdin at EOF. Use `await snapshot(p.stdout)` to fix the end at the current byte count. Snapshots share the retention limits of their source. A reader that falls behind the retained range gets an error. For large pipelines that require backpressure, put the pipeline inside one Bash command.

For display, `output` contains the complete combined UTF-8 text in the order the host observed the streams. Pending, oversized or non-UTF-8 results have a `preview` instead. Use the separate descriptors for exact bytes.

```js
const p = await poll(id);
const page = await read(p.stdout, { offset: p.stdout.start, limit: 4096 });
return { text: page.text, next: page.next, eof: page.eof };
```

`read` returns immediately. Continue at `next` even if a UTF-8 character crossed the page boundary. An empty page with `eof: false` can grow later. Use `encoding: "base64"` for binary data and read the `data` field. Offsets and limits count bytes. Each descriptor reports the first available offset (`start`), total bytes observed (`bytes`) and whether the stream ended (`eof`) as of the query.

## Provide input

Omitting `stdin` gives the child EOF. A string supplies literal UTF-8 text. A file descriptor such as `{ type: "file", path: "report.json" }` reads a file relative to the host working directory. Both close automatically. For explicit control, open a pipe and close it after the last write.

```js
const p = await bash("cat", { stdin: { type: "interactive" }, yieldMs: 0 });
await write(p.id, "hello\n");
await close(p.id);
return await wait(p.id);
```

A successful write queues data. A full or closed queue rejects the write. Closing drains queued data before EOF.

## Show an image

```js
const result = await readImage("screenshot.png");
if (result.type === "image") image(result);
else return result;
```

`readImage` also accepts a file or process output descriptor. A pending read can be retrieved with `wait`. The host checks PNG, JPEG, GIF and WebP signatures. An evicted result reports `expired: true`.

## Default budgets

| Resource                 | Limit                                                |
| ------------------------ | ---------------------------------------------------- |
| QuickJS memory           | 256 MiB per worker                                   |
| Session history          | 64 MiB in memory, oldest pages evicted first         |
| Each stdout or stderr    | 8 MiB within the session budget                      |
| Combined inline output   | 1 MiB within the session budget, preview up to 4 KiB |
| One read                 | 64 KiB by default, up to 1 MiB                       |
| Interactive stdin        | 16 queued writes of up to 64 KiB each                |
| One image read           | 4 MiB                                                |
| Text sent to the model   | 40,000 UTF-16 code units per round                   |
| Images sent to the model | 8 Mi base64 characters per round                     |

The host returns ordered content blocks, `omittedChars` and `omittedImages`. Text, console output, errors and return values share the text budget. Images are included whole or omitted. When a later step needs a permanent copy, write it to a file explicitly.
