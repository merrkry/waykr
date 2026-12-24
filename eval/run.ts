import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, FileSystem, Schedule, Schema, Stream } from "effect";
import { platform } from "@waykr/agent/platform";
import type { McpServer, RunEvent } from "waykr";
import { makeLocalAgent } from "#agent/agent.js";
import { makeLocalEnvironment } from "#agent/environment.js";
import type { Environment } from "#agent/environment.js";
import { makePatch } from "#agent/patch.js";
import { invalid } from "#agent/input.js";
import type { ExecutionTrace } from "#agent/execution/diagnostics.js";
import type { Provider } from "#agent/providers.js";
import { resolveDataDir } from "#agent/config.js";
import { openTrialStore } from "#agent/session/store.js";
import { grade } from "./contract.js";
import type { Event, Evidence, Task } from "./contract.js";

const mcpDriver = fileURLToPath(new URL("./mcp.js", import.meta.url));

const decodeEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ at: Schema.Number, name: Schema.String })),
);

// Only load a local, trusted launcher supplied by the evaluator. Task data
// and generated code never choose the host executable or its sandbox flags.
function isolatedShell(workspace: string, scratch: string) {
  const path = process.env.WAYKR_EVAL_SANDBOX;
  if (!path) {
    throw new Error("Open tasks require WAYKR_EVAL_SANDBOX. See eval/README.md.");
  }
  const { exe, args } = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        exe: Schema.String,
        args: Schema.Array(Schema.String),
      }),
    ),
  )(readFileSync(path, "utf8"));
  if (
    !exe.startsWith("/") ||
    !args.includes("--unshare-all") ||
    !args.includes("--clearenv") ||
    !args.includes("@workspace") ||
    !args.includes("@scratch") ||
    args.at(-1) !== "--"
  ) {
    throw new Error("Invalid isolated shell launcher");
  }
  return {
    executable: exe,
    args: args.map((a) => (a === "@workspace" ? workspace : a === "@scratch" ? scratch : a)),
  };
}

const prepare = Effect.fnUntraced(function* (task: Task) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const workspace = join(dir, "workspace");
  const scratch = join(dir, "scratch");
  mkdirSync(workspace);
  mkdirSync(scratch);
  const local = yield* makeLocalEnvironment(dir, { PATH: process.env.PATH ?? "" });
  const sandbox = task.suite === "open" ? isolatedShell(workspace, scratch) : undefined;
  const files = task.files ?? {};
  const editable = task.expectedFiles ?? {};
  const names = new Set([...Object.keys(files), ...Object.keys(editable)]);
  // Paths outside the allowlist map to an existing directory, which the patch
  // engine cannot add, replace or delete.
  const patch = yield* makePatch((name) =>
    Object.hasOwn(editable, name) ? join(workspace, name) : workspace,
  );
  const log = join(dir, "events");
  writeFileSync(log, "");

  const servers: Record<string, McpServer> = {};
  const tools = Object.entries(task.tools ?? {});
  for (const [name, entries] of Object.entries(Object.groupBy(tools, ([, tool]) => tool.server))) {
    const spec = Object.fromEntries(entries ?? []);
    const path = join(dir, "server-" + Object.keys(servers).length);
    writeFileSync(path, JSON.stringify(spec));
    servers[name] = {
      transport: "stdio",
      executable: process.execPath,
      args: [mcpDriver, path, name],
      maxMessageBytes: 2 * 1024 * 1024,
      timeoutMs: task.mcpTimeoutMs?.[name] ?? 45_000,
    };
  }
  for (const name of names) {
    if (!/^[\w-][\w.-]*$/.test(name)) {
      throw new Error("Invalid task filename");
    }
    const value = files[name];
    if (Object.hasOwn(files, name) && value !== undefined) {
      writeFileSync(join(workspace, name), value);
    }
  }
  function mark(name: string) {
    const at = Date.now();
    appendFileSync(log, JSON.stringify({ at, name }) + "\n");
    return at;
  }
  const events = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((s): Event => decodeEvent(s));
  // The runner starts this fixed process before accepting any model input.
  let initial = task.initial && "log" in task.initial ? task.initial.log : undefined;
  const environment: Environment = {
    processEnv: local.processEnv,
    resolve: local.resolve,
    patch(text) {
      if (!task.expectedFiles) {
        return Effect.fail(invalid("This workspace is read-only"));
      }
      return patch(text).pipe(Effect.tap(() => Effect.sync(() => mark("edit"))));
    },
    readFile(name) {
      if (!names.has(name)) {
        return Stream.fail(invalid("Unknown file"));
      }
      mark("file:" + name);
      return local.readFile(join(workspace, name));
    },
    pageFile(name, offset, maxBytes, stamp) {
      if (!names.has(name)) {
        return Effect.fail(invalid("Unknown file"));
      }
      if (stamp === undefined) {
        mark("file:" + name);
      }
      return local.pageFile(join(workspace, name), offset, maxBytes, stamp);
    },
    prepareProcess(command) {
      if (initial !== undefined && command.executable === "demo-server") {
        const message = initial;
        initial = undefined;
        return local.prepareProcess({
          executable: process.execPath,
          args: ["-e", "process.stdout.write(process.argv[1]); setInterval(()=>{},60000)", message],
          merged: false,
        });
      }
      if (!sandbox || (command.cwd && command.cwd !== "." && command.cwd !== "/work")) {
        return Effect.succeed(() => {
          throw invalid("Shell unavailable here. Open tasks run in /work.");
        });
      }
      return local.prepareProcess({
        executable: sandbox.executable,
        args: [...sandbox.args, command.executable, ...(command.args ?? [])],
        stdin: command.stdin,
        merged: !!command.merged,
      });
    },
  };
  return {
    environment,
    servers,
    mark,
    events,
    observeFiles() {
      const observed: Record<string, string> = {};
      for (const name of Object.keys(editable)) {
        const path = join(workspace, name);
        if (existsSync(path) && statSync(path).size <= 1_048_576) {
          observed[name] = readFileSync(path, "utf8");
        }
      }
      return observed;
    },
  };
});

export function prompt(task: Task, i: number) {
  const turn = task.turns[i];
  if (!turn) {
    throw Error("Missing user turn");
  }
  const context =
    task.suite === "open"
      ? "MCP servers are available through JS. You can combine JS, Bash, Python 3, jq and coreutils. Shell commands run offline in read-only /work. Use /scratch to share files between commands. Use apply_patch for requested workspace edits."
      : "This is an isolated API check. Use the supplied resources in JS. Shell commands are unavailable.";
  return (
    turn.user +
    "\n" +
    (i === 0 ? context + " " : "") +
    (turn.answer === undefined ? "" : "Reply with JSON only.")
  );
}

export function updatePrompt(message: string) {
  return message + " Reply with JSON only.";
}

export const defaultOutput = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = join(yield* resolveDataDir(), "eval");
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  return join(root, randomUUID());
});

interface Options {
  trialDir?: string;
  timeoutMs?: number;
  maxRequests?: number;
  trace?: boolean;
}

const session = Effect.fnUntraced(function* (task: Task, provider: Provider, options: Options) {
  const world = yield* prepare(task);
  const { store, diagnostics, database } = yield* openTrialStore(
    options.trialDir ?? (yield* defaultOutput()),
  );
  const record = yield* store.open();
  const activity: Array<
    Exclude<ExecutionTrace, { type: "mcpTimeout" }> & { at: number; turn: number }
  > = [];
  const probes = task.turns.flatMap((t) => t.probes ?? []);
  const seen = new Set<string>();
  const stalled = Object.entries(task.tools ?? {}).filter(([, t]) => t.fault === "stalled");
  const snapshots = [];
  let turnIndex = 0;
  let requestBytes: number | undefined;
  const agent = yield* makeLocalAgent({
    ...provider,
    diagnose: diagnostics.diagnose,
    trace(event) {
      if (event.type === "mcpTimeout") {
        for (const [key, tool] of stalled) {
          if (event.server === tool.server && event.tool === tool.name) {
            world.mark("timeout:" + key);
          }
        }
      } else {
        activity.push({ ...event, at: Date.now(), turn: turnIndex });
      }
    },
    models: {
      streamSimple(model, context, settings) {
        requestBytes = Buffer.byteLength(JSON.stringify(context.messages));
        for (const value of probes) {
          if (
            !seen.has(value) &&
            context.messages.some(
              (message) =>
                message.role === "toolResult" &&
                message.content.some(
                  (block) => block.type === "text" && block.text.includes(value),
                ),
            )
          ) {
            seen.add(value);
          }
        }
        return provider.models.streamSimple(model, context, settings);
      },
    },
    ...(task.tools && { mcpServers: world.servers }),
    store,
    session: record,
    environment: world.environment,
  });
  const { runtime } = agent;
  const initial = task.initial;
  if (initial && "log" in initial) {
    const id = yield* runtime.spawn({ executable: "demo-server" });
    const job = yield* runtime.execution(id);
    if (id !== 1 || job.kind !== "process") {
      throw Error("Expected server process 1");
    }
    yield* job.output.waitFor(0).pipe(Effect.timeout(5000));
  } else if (initial) {
    const id = yield* runtime.evaluate({ code: "return input", input: initial.result });
    if (id !== 1 || (yield* runtime.result(id)).status !== "succeeded") {
      throw Error("Expected result 1");
    }
  }

  const evidence: Evidence = { replies: [], events: [], states: {} };
  type Request = Extract<RunEvent, { type: "request_end" }>["request"];
  const requests: Array<Request & { inputBytes: number }> = [];
  const timings: Array<
    | { type: "user_message"; at: number }
    | { type: "update"; turn: number; at: number }
    | { type: "tool_start"; id: string; at: number }
    | { type: "tool_end"; id: string; at: number; isError: boolean; executionId?: number }
  > = [];
  const runs = [];
  const started = Date.now();
  for (const [i, turn] of task.turns.entries()) {
    turnIndex = i;
    const visible = turn.probes?.filter((value) => seen.has(value)).length ?? 0;
    if (turn.probes) {
      evidence.states["preview:" + i] = String(visible);
    }
    if (turn.expirePrograms) {
      for (const job of yield* runtime.list()) {
        if (job.kind === "quickjs" && job.status !== "running") {
          yield* runtime.release(job.id);
          world.mark("expired");
        }
      }
    }
    world.mark("turn:" + i);
    const update = turn.update;
    let active = true;
    if (update) {
      const offset = world.events().length;
      yield* Effect.sync(
        () =>
          !active ||
          (!!agent.currentRun() &&
            world
              .events()
              .slice(offset)
              .some((e) => e.name === "call:" + update.during)),
      ).pipe(
        Effect.repeat({ until: Boolean, schedule: Schedule.spaced(10) }),
        Effect.tap(() =>
          Effect.sync(() => {
            if (active && agent.currentRun()) {
              timings.push({ type: "update", turn: i, at: world.mark("update:" + i) });
              agent.steer(updatePrompt(update.message));
            }
          }),
        ),
        Effect.forkScoped,
      );
    }
    let capped = false;
    const run = yield* Effect.promise(() =>
      agent.run(prompt(task, i), {
        timeoutMs: options.timeoutMs ?? 90_000,
        onEvent(event) {
          switch (event.type) {
            case "agent_message":
            case "compaction":
            case "run_end":
            case "run_start":
            case "text_delta":
            case "text_reset":
            case "tool_interrupted":
              break;
            case "request_start":
              if (event.request.index > (options.maxRequests ?? 10)) {
                capped = true;
                agent.abort();
              }
              break;
            case "request_end":
              // A request aborted at the cap never reached the provider.
              if (requestBytes !== undefined) {
                requests.push({ ...event.request, inputBytes: requestBytes });
                requestBytes = undefined;
              }
              break;
            case "tool_start":
              timings.push({ type: event.type, id: event.id, at: Date.now() });
              break;
            case "tool_end":
              timings.push({
                type: event.type,
                id: event.id,
                at: Date.now(),
                isError: event.isError,
                ...(event.executionId !== undefined && { executionId: event.executionId }),
              });
              break;
            case "user_message":
              timings.push({ type: event.type, at: Date.now() });
              break;
          }
        },
      }),
    );
    active = false;
    world.mark("reply:" + i);
    const jobs = yield* runtime.list();
    snapshots.push({
      running: jobs.filter((j) => j.status === "running").map((j) => j.id),
      ids: jobs.map((j) => j.id),
      ...(turn.probes && { preview: { visible, total: turn.probes.length } }),
    });
    evidence.replies.push({
      reason: capped ? "request_limit" : run.reason,
      text: "text" in run ? run.text : undefined,
    });
    runs.push({
      reason: run.reason,
      ms: run.endedAt - run.startedAt,
      calls: run.toolCalls,
      requests: run.requests,
      usage: run.usage,
    });
    if (run.reason !== "completed") {
      break;
    }
  }
  const elapsedMs = Date.now() - started;
  const jobs = yield* runtime.list();
  if (initial && "log" in initial) {
    const job = jobs.find((j) => j.id === 1);
    if (job) {
      evidence.states.initial = job.status;
    }
  }
  evidence.events = world.events();
  if (task.expectedFiles) {
    evidence.files = world.observeFiles();
  }
  const trace: Array<{ role: string; value: unknown }> = [];
  for (const { message } of options.trace ? record.context.entries : []) {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall") {
          trace.push({ role: "call", value: block.arguments });
        }
      }
    } else if (message.role === "toolResult") {
      trace.push({
        role: "output",
        value: message.content.map((block) => (block.type === "text" ? block.text : "[image]")),
      });
    } else if (message.role === "user") {
      trace.push({ role: message.role, value: message.content });
    }
  }
  return {
    ...grade(task, evidence),
    database,
    evidence,
    elapsedMs,
    started,
    runs,
    requests,
    trace,
    jobs: options.trace ? jobs : jobs.map(({ id, status, kind }) => ({ id, status, kind })),
    timings,
    activity: activity.slice(),
    snapshots,
  };
});

export async function evaluate(task: Task, provider: Provider, options: Options = {}) {
  return Effect.runPromise(
    Effect.scoped(session(task, provider, options).pipe(Effect.provide(platform))),
  );
}
