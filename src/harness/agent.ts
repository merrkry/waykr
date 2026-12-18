import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentOptions, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { getPromptCacheTtlMs, normalizeContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type {
  Api,
  AssistantMessageEvent,
  Message,
  Model,
  UserMessage,
} from "@earendil-works/pi-ai";
import { Deferred, Effect, FileSystem, Predicate } from "effect";
import type { Environment } from "../environment.js";
import type { Limits } from "../execution/supervisor.js";
import type { Bindings } from "../quickjs/backend.js";
import { notificationBytes } from "../quickjs/protocol.js";
import { historyBindings } from "../quickjs/history.js";
import { openSessionStore } from "../session/store.js";
import type { SessionStore } from "../session/store.js";
import { makeRuntime } from "../runtime.js";
import type { RuntimeEvent } from "../runtime.js";
import { makeCacheStats } from "./cache.js";
import { compact, summaryMessage } from "./compaction.js";
import { execParameters, parseExecSource } from "./exec.js";
import { makeObserver, newBatch } from "./observe.js";
import { execDescription, systemPrompt } from "./prompt.js";
import { openTranscript } from "./transcript.js";

interface Options extends Pick<AgentOptions, "streamFn" | "getApiKey"> {
  model: Model<Api>;
  systemPrompt?: string;
  /** Create a new, private JSONL file for this run. Includes model and tool output. */
  transcriptPath?: string;
  store?: SessionStore;
  sessionId?: string;
  environment?: Environment;
  limits?: Limits;
  bindings?: Bindings;
}

const temporaryStore = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  return yield* openSessionStore(dir + "/history.db");
});

// A provider may reject the input before or just after "start". Hold only
// that event so Pi sees a single response and never replays partial output.
async function retryOverflow(
  source: AssistantMessageEventStream,
  window: number,
  retry: () => Promise<AssistantMessageEventStream | undefined>,
) {
  const prefix: Array<AssistantMessageEvent> = [];
  const events = source[Symbol.asyncIterator]();
  for (;;) {
    const next = await events.next();
    if (next.done) {
      break;
    }
    const event = next.value;
    prefix.push(event);
    if (event.type === "start") {
      continue;
    }
    const reply =
      event.type === "error" ? event.error : event.type === "done" ? event.message : undefined;
    if (reply && !reply.content.length && isContextOverflow(reply, window)) {
      const replacement = await retry();
      if (replacement) {
        return replacement;
      }
    }
    break;
  }
  return new (class extends AssistantMessageEventStream {
    override result() {
      return source.result();
    }
    override async *[Symbol.asyncIterator]() {
      yield* prefix;
      for (;;) {
        const next = await events.next();
        if (next.done) {
          return;
        }
        yield next.value;
      }
    }
  })();
}

export const makeHarness = Effect.fn("makeHarness")(function* (options: Options) {
  if (options.sessionId !== undefined && !options.store) {
    return yield* Effect.fail(new Error("Reopening a session requires its store"));
  }
  const store = options.store ?? (yield* temporaryStore());
  const session = yield* store.open(options.sessionId);
  const bindings = { ...options.bindings, ...historyBindings(store, session.id) };
  const record =
    options.transcriptPath === undefined
      ? undefined
      : yield* openTranscript(options.transcriptPath);
  let batch = newBatch(options.model.contextWindow);
  const notices: Array<RuntimeEvent> = [];
  let pressure: Extract<RuntimeEvent, { type: "capacityPressure" }> | undefined;
  let dropped = 0;
  let noticeBytes = 0;
  const wake = () => Deferred.doneUnsafe(batch.wake, Effect.void);
  const runtime = yield* makeRuntime({
    generation: session.generation,
    environment: options.environment,
    limits: options.limits,
    publish: (event) => {
      if (event.type === "capacityPressure") {
        pressure = event;
      } else {
        const size = Buffer.byteLength(JSON.stringify(event)) + Number(notices.length > 0);
        if (noticeBytes + size <= notificationBytes) {
          notices.push(event);
          noticeBytes += size;
        } else {
          dropped++;
        }
      }
      wake();
    },
    recordQuery: record,
  });
  const observe = makeObserver(runtime, options.model.input.includes("image"));
  const compat = options.model.compat;
  const raw = !!(
    compat &&
    "supportsOpenAIGrammarTools" in compat &&
    compat.supportsOpenAIGrammarTools
  );
  function submit(
    start: ReturnType<typeof runtime.evaluate>,
    waitMs: number,
    signal?: AbortSignal,
  ) {
    const current = batch;
    const deadline = performance.now() + waitMs;
    const work = start.pipe(
      Effect.mapError((error) => {
        if (Predicate.isTagged(error, "CapacityExceeded")) {
          return new Error(
            raw
              ? 'Capacity full. Start exec with // @exec: {"management":true} to list or cancel executions.'
              : "Capacity full. Use exec with management: true to list or cancel executions.",
          );
        }
        if (Predicate.isTagged(error, "ManagementBusy")) {
          return new Error(
            "Management slot busy. Retry after the current management execution ends.",
          );
        }
        return error;
      }),
      Effect.flatMap((id) => observe(id, deadline, current)),
    );
    return Effect.runPromise(work, signal ? { signal } : {});
  }
  const exec: AgentTool<typeof execParameters> = {
    name: "exec",
    label: "Execute JavaScript",
    parameters: execParameters,
    description: execDescription(raw),
    constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/s" } },
    execute(_, args, signal) {
      const { code, waitMs = 1000, management } = raw ? parseExecSource(args.code) : args;
      const start = management ? runtime.manage(code) : runtime.evaluate({ code }, bindings);
      return submit(start, waitMs, signal);
    },
  };
  // Regenerate the base prompt and tools for the active provider. Keep section
  // updates at their original positions in the conversation.
  const previous = session.context.initial;
  function conversation() {
    const { compaction, entries } = session.context;
    const history = entries.map(({ message }) => message);
    return compaction ? [summaryMessage(compaction), ...history] : history;
  }
  const prompt = typeof previous?.content === "string" ? previous.content : systemPrompt;
  const cache = makeCacheStats();
  const streamFn: StreamFn = async (model, context, request) => {
    cache.start(getPromptCacheTtlMs(model, request));
    const stream = await options.streamFn(model, context, request);
    // Both conversational and summary requests count toward provider usage.
    void stream.result().then(cache.finish);
    return stream;
  };
  function pendingNotice() {
    return notices.length || pressure || dropped
      ? "Execution notices (data from running work): " +
          JSON.stringify({ events: notices, pressure, dropped })
      : "";
  }
  function convertToLlm(messages: Array<Message>) {
    // Pi folds system updates into the prefix on providers without inline
    // support. Adapt only the outgoing request so history keeps the real role.
    if (
      compat &&
      "supportsMidConvoSystemMessages" in compat &&
      compat.supportsMidConvoSystemMessages
    ) {
      return messages;
    }
    return messages.map((message): Message =>
      message.role === "system" && message.sections?.fork
        ? {
            role: "user",
            content: `[Waykr fork notice] ${message.sections.fork}`,
            timestamp: message.timestamp,
          }
        : message,
    );
  }
  async function replaceHistory(
    messages: Array<Message>,
    signal?: AbortSignal,
    retryNotice?: string,
  ) {
    const replacement = await compact(
      { ...options, streamFn },
      session.context,
      messages,
      retryNotice === undefined ? pendingNotice : () => retryNotice,
      signal,
      retryNotice !== undefined,
    );
    if (!replacement) {
      return false;
    }
    signal?.throwIfAborted();
    await Effect.runPromise(session.append(replacement));
    // Pi keeps separate copies for the active loop and subsequent prompts.
    messages.splice(1, messages.length - 1, ...conversation());
    agent.state.messages = messages;
    if (record) {
      await Effect.runPromise(record(replacement));
    }
    return true;
  }
  let active: Array<Message>;
  let delivered: (UserMessage & { content: string }) | undefined;
  const agent = new Agent({
    initialState: {
      model: options.model,
      systemPrompt: options.systemPrompt ?? prompt,
      tools: [exec],
    },
    async streamFn(model, context, request) {
      const source = await streamFn(model, context, request);
      return retryOverflow(source, model.contextWindow, async () => {
        const notice = delivered;
        const signal = request?.signal;
        if (signal?.aborted || !(await replaceHistory(active, signal, notice?.content ?? ""))) {
          return;
        }
        const messages = convertToLlm(notice ? [...active, notice] : active);
        return streamFn(model, normalizeContext({ messages }), request);
      });
    },
    ...(options.getApiKey && { getApiKey: options.getApiKey }),
    steeringMode: "all",
    toolExecution: "parallel",
    convertToLlm,
    async transformContext(messages, signal) {
      active = messages;
      delivered = undefined;
      await replaceHistory(messages, signal);
      batch = newBatch(options.model.contextWindow);
      if (agent.hasQueuedMessages()) {
        wake();
      }
      const content = pendingNotice();
      if (!content) {
        return messages;
      }
      // Notices only reach the next request. Pi does not emit message events for them.
      notices.length = 0;
      noticeBytes = 0;
      pressure = undefined;
      dropped = 0;
      const notice = { role: "user" as const, content, timestamp: Date.now() };
      await Effect.runPromise(session.append(notice, true));
      if (record) {
        await Effect.runPromise(record({ ...notice, transient: true }));
      }
      delivered = notice;
      return [...messages, notice];
    },
  });
  const current = agent.state.messages[0];
  if (current?.role === "system" && JSON.stringify(current) !== JSON.stringify(previous)) {
    yield* session.append(current);
  }
  agent.state.messages = [...agent.state.messages, ...conversation()];
  if (record) {
    for (const message of agent.state.messages) {
      yield* record(message);
    }
  }
  agent.subscribe(async (event) => {
    if (event.type === "message_end") {
      if (event.message.role === "assistant") {
        batch.pending = event.message.content.filter(
          (block) => block.type === "toolCall" && block.name === "exec",
        ).length;
      }
      await Effect.runPromise(session.append(event.message));
      if (record) {
        await Effect.runPromise(record(event.message));
      }
    }
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      agent.abort();
      await agent.waitForIdle();
    }),
  );
  return {
    runtime,
    store,
    sessionId: session.id,
    cacheStats: cache.snapshot,
    prompt: agent.prompt.bind(agent),
    subscribe: agent.subscribe.bind(agent),
    abort: () => agent.abort(),
    steer(content: string) {
      agent.steer({ role: "user", content, timestamp: Date.now() });
      wake();
    },
  };
});
