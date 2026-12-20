import { contentText, createInitialSystemMessage, normalizeContext } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { Deferred, Effect, FileSystem, Predicate } from "effect";
import { summary as mcpSummary } from "../mcp/discovery.js";
import { makeRegistry } from "../mcp/registry.js";
import type { McpServer } from "../mcp/client.js";
import { makeLocalEnvironment } from "../environment.js";
import type { Environment } from "../environment.js";
import type { Limits } from "../execution/supervisor.js";
import { discoveryGuide } from "../quickjs/api.js";
import { historyBindings } from "../quickjs/history.js";
import type { Outcome, RunResult } from "../session/runs.js";
import { openSessionStore } from "../session/store.js";
import type { SessionStore } from "../session/store.js";
import { makeRuntime } from "../runtime.js";
import { makeCacheStats } from "./cache.js";
import { compact, observationBudget, responseReserve, room, summaryMessage } from "./compaction.js";
import { execParameters } from "./exec.js";
import { makeNotices } from "./notices.js";
import { newBatch } from "./observe.js";
import type { Batch } from "./observe.js";
import { execDescription, systemPrompt } from "./prompt.js";
import { makeGenerate } from "./provider.js";
import type { Provider } from "./provider.js";
import { makeTools } from "./tools.js";
import { persist, trackRun } from "./run.js";
import type { Run, RunOptions } from "./run.js";

export interface AgentConfig extends Provider {
  systemPrompt?: string;
  sessionId?: string;
  limits?: Limits;
  /** Trusted stdio or Streamable HTTP MCP servers keyed by exact, case-sensitive aliases. */
  mcpServers?: Readonly<Record<string, McpServer>>;
}

export interface HarnessOptions extends AgentConfig {
  store?: SessionStore;
  environment?: Environment;
  loadSections?: Effect.Effect<Record<string, string>, Error>;
}

const temporaryStore = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  return yield* openSessionStore(dir + "/history.db");
});

export const makeHarness = Effect.fn("makeHarness")(function* (options: HarnessOptions) {
  if (options.sessionId !== undefined && !options.store) {
    return yield* Effect.fail(new Error("Reopening a session requires its store"));
  }
  const store = options.store ?? (yield* temporaryStore());
  const session = yield* store.open(options.sessionId);
  const bindings = historyBindings(store, session.id);
  const notices = makeNotices();
  const steering: Array<UserMessage> = [];
  let batch: Batch | undefined;
  let steeringTokens = 0;
  const wake = () => {
    if (batch) {
      Deferred.doneUnsafe(batch.wake, Effect.void);
    }
  };
  const environment = options.environment ?? (yield* makeLocalEnvironment());
  const mcp =
    options.mcpServers && Object.keys(options.mcpServers).length
      ? yield* makeRegistry(options.mcpServers, environment.resolve)
      : undefined;
  const runtime = yield* makeRuntime({
    mcp,
    generation: session.generation,
    environment,
    limits: options.limits,
    publish(event) {
      notices.publish(event);
      wake();
    },
  });
  const { model } = options;
  const compat = options.model.compat;
  const raw = !!(
    compat &&
    "supportsOpenAIGrammarTools" in compat &&
    compat.supportsOpenAIGrammarTools
  );
  const execute = makeTools(runtime, bindings, raw, model.input.includes("image"));
  const previous = session.context.initial;
  const prompt = typeof previous?.content === "string" ? previous.content : systemPrompt;
  const currentSystem = createInitialSystemMessage(options.systemPrompt ?? prompt, [
    {
      name: "exec",
      parameters: execParameters,
      description: execDescription(raw) + (mcp ? "\n\n" + discoveryGuide : ""),
      constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/s" } },
    },
  ]);
  if (!currentSystem) {
    return yield* Effect.fail(new Error("Missing system prompt"));
  }
  const readInitial = Effect.map(options.loadSections ?? Effect.succeed({}), (sections) =>
    Object.keys(sections).length ? { ...currentSystem, sections } : currentSystem,
  );
  let initial = yield* readInitial;
  if (JSON.stringify(previous) !== JSON.stringify(initial)) {
    yield* session.append(initial);
  }
  const cache = makeCacheStats();
  function convertToLlm(messages: Array<Message>) {
    // Keep remote descriptions at data priority even when a provider allows
    // mid-conversation system instructions. History records the update's origin.
    const inline =
      compat && "supportsMidConvoSystemMessages" in compat && compat.supportsMidConvoSystemMessages;
    return messages.map((message): Message => {
      if (message.role !== "system") {
        return message;
      }
      const { mcp, fork } = message.sections ?? {};
      if (!mcp && (!fork || inline)) {
        return message;
      }
      return {
        role: "user",
        content: mcp ?? `[Waykr fork notice] ${fork}`,
        timestamp: message.timestamp,
      };
    });
  }

  async function loop(
    input: UserMessage["content"],
    signal: AbortSignal,
    run: Run,
  ): Promise<Outcome> {
    let phase: "compaction_error" | "provider_error" = "provider_error";
    const generate = makeGenerate(options, cache, signal, run);
    function messages() {
      const { compaction, entries } = session.context;
      return convertToLlm([
        initial,
        ...(compaction ? [summaryMessage(compaction)] : []),
        ...entries.map((e) => e.message),
      ]);
    }
    async function replace(retryNotice?: string) {
      phase = "compaction_error";
      const replacement = await compact(
        { model, generate, readInitial: () => Effect.runPromise(readInitial, { signal }) },
        session.context,
        messages(),
        retryNotice ?? notices.pending(),
        retryNotice !== undefined,
      );
      signal.throwIfAborted();
      if (replacement) {
        const changed =
          JSON.stringify(initial.sections) !== JSON.stringify(replacement.initial.sections);
        await persist(session.append(replacement.event, changed ? replacement.initial : undefined));
        initial = replacement.initial;
        run.compacted();
      }
      phase = "provider_error";
      return !!replacement;
    }
    async function updateServers() {
      const entry = session.context.entries.findLast(
        ({ message }) => message.role === "system" && message.sections?.mcp !== undefined,
      );
      const previous = entry?.message.role === "system" ? entry.message.sections?.mcp : undefined;
      if (!mcp && !previous) {
        return;
      }
      const text = mcp ? mcpSummary(mcp) : "No MCP servers are configured.";
      if (
        previous === text ||
        room(model, messages(), text) < Math.min(responseReserve, model.maxTokens)
      ) {
        return;
      }
      await persist(
        session.append({
          role: "system",
          content: "",
          sections: { mcp: text },
          timestamp: Date.now(),
        }),
      );
    }
    async function infer() {
      await replace();
      await updateServers();
      const base = messages();
      const target = Math.min(responseReserve, room(model, base, ""));
      const content = notices.take((text) => room(model, base, text) >= target);
      const notice = { role: "user" as const, content, timestamp: Date.now() };
      if (content) {
        await persist(session.append({ ...notice, role: "notice" }));
      }
      const request = (items: Array<Message>, attempt: number) =>
        generate(normalizeContext({ messages: content ? [...items, notice] : items }), {
          purpose: "conversation",
          attempt,
        });
      const { reply, streamed } = await request(base, 1);
      if (
        !streamed &&
        !reply.content.length &&
        isContextOverflow(reply, model.contextWindow) &&
        (await replace(content))
      ) {
        return (await request(messages(), 2)).reply;
      }
      return reply;
    }
    signal.throwIfAborted();
    await persist(
      session.append({
        role: "user",
        timestamp: Date.now(),
        content: input,
      }),
    );
    for (;;) {
      if (signal.aborted) {
        return { reason: "aborted" };
      }
      steeringTokens = 0;
      for (const message of steering.splice(0)) {
        await persist(session.append(message));
      }
      let reply;
      try {
        reply = await infer();
      } catch (error) {
        if (Predicate.isTagged(error, "StorageError")) {
          throw error;
        }
        if (signal.aborted) {
          return { reason: "aborted" };
        }
        return { reason: phase, error: error instanceof Error ? error.message : String(error) };
      }
      if (signal.aborted || reply.stopReason === "aborted") {
        return { reason: "aborted" };
      }
      const calls = reply.content.filter((block) => block.type === "toolCall");
      if (
        reply.stopReason !== "stop" &&
        reply.stopReason !== "length" &&
        !(reply.stopReason === "toolUse" && calls.length)
      ) {
        return {
          reason: "provider_error",
          error: reply.errorMessage ?? "Unexpected provider response: " + reply.stopReason,
        };
      }
      await persist(session.append(reply));
      if (reply.stopReason === "length") {
        return { reason: "length", text: contentText(reply.content) };
      }
      if (calls.length) {
        const current = newBatch(model.contextWindow, observationBudget(model, initial, reply));
        current.pending = calls.length;
        batch = current;
        if (steering.length || notices.pending()) {
          wake();
        }
        const results = await Promise.all(
          calls.map(async (call) => {
            await run.toolStarted(call.id);
            const { message, executionId } = await execute(call, current, signal);
            await run.emit({
              type: "tool_end",
              id: call.id,
              isError: message.isError,
              ...(executionId !== undefined && { executionId }),
            });
            return message;
          }),
        );
        batch = undefined;
        for (const result of results) {
          await persist(session.append(result));
        }
      }
      if (signal.aborted) {
        return { reason: "aborted" };
      }
      if (!calls.length && !steering.length) {
        return { reason: "completed", text: contentText(reply.content) };
      }
    }
  }
  let active:
    | { controller: AbortController; done: Promise<RunResult>; accepting: boolean }
    | undefined;
  let closed = false;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      active?.controller.abort();
      try {
        await active?.done;
      } finally {
        session.context.entries.length = 0;
        delete session.context.compaction;
      }
    }),
  );
  return {
    runtime,
    store,
    sessionId: session.id,
    cacheStats: cache.snapshot,
    run(this: void, input: UserMessage["content"], settings: RunOptions = {}): Promise<RunResult> {
      if (closed || active) {
        return Promise.reject<RunResult>(
          new Error(closed ? "Harness closed" : "Run already active"),
        );
      }
      const { signal, timeoutMs } = settings;
      if (
        timeoutMs !== undefined &&
        (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
      ) {
        return Promise.reject(new RangeError("timeoutMs must fit a nonnegative timer interval"));
      }
      // Take ownership before the first asynchronous write. Only a plain text
      // block has the same meaning as a string.
      const content =
        typeof input === "string"
          ? input
          : input.length === 1 && input[0]?.type === "text" && input[0].textSignature === undefined
            ? input[0].text
            : structuredClone(input);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const timeout = new Error("Run timed out");
      const expire = () => controller.abort(timeout);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) {
        cancel();
      }
      if (timeoutMs === 0) {
        expire();
      }
      const timer = timeoutMs ? setTimeout(expire, timeoutMs) : undefined;
      const run = trackRun(session, model, store, controller.signal, settings);
      async function drive() {
        await run.begin();
        let outcome: Outcome;
        try {
          outcome = controller.signal.aborted
            ? { reason: "aborted" }
            : await loop(content, controller.signal, run);
          if (controller.signal.reason === timeout) {
            outcome = { reason: "timeout" };
          }
        } catch (error) {
          if (!Predicate.isTagged(error, "StorageError")) {
            throw error;
          }
          outcome = { reason: "storage_error", error: String(error) };
        }
        if (active) {
          active.accepting = false;
        }
        return run.finish(outcome);
      }
      const done = drive().finally(() => {
        signal?.removeEventListener("abort", cancel);
        clearTimeout(timer);
        active = undefined;
        batch = undefined;
        steering.length = 0;
        steeringTokens = 0;
      });
      active = { controller, done, accepting: true };
      return done;
    },
    abort: () => active?.controller.abort(),
    steer(this: void, content: string) {
      if (!active?.accepting || active.controller.signal.aborted) {
        throw new Error("No active run");
      }
      const cost = 1 + estimateTextTokens(content);
      if (steeringTokens + cost > model.contextWindow) {
        throw new RangeError("Pending steering messages exceed the context window");
      }
      steeringTokens += cost;
      steering.push({ role: "user", content, timestamp: Date.now() });
      wake();
    },
  };
});
