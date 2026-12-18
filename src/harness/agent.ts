import { contentText, createInitialSystemMessage, normalizeContext } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { Deferred, Effect, FileSystem, Predicate } from "effect";
import type { Environment } from "../environment.js";
import type { Limits } from "../execution/supervisor.js";
import type { Bindings } from "../quickjs/backend.js";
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
import type { Listener, Run, RunOptions } from "./run.js";

export interface HarnessOptions extends Provider {
  systemPrompt?: string;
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

export const makeHarness = Effect.fn("makeHarness")(function* (options: HarnessOptions) {
  if (options.sessionId !== undefined && !options.store) {
    return yield* Effect.fail(new Error("Reopening a session requires its store"));
  }
  const store = options.store ?? (yield* temporaryStore());
  const session = yield* store.open(options.sessionId);
  const bindings = { ...options.bindings, ...historyBindings(store, session.id) };
  const notices = makeNotices();
  const steering: Array<UserMessage> = [];
  let batch: Batch | undefined;
  let steeringTokens = 0;
  const wake = () => {
    if (batch) {
      Deferred.doneUnsafe(batch.wake, Effect.void);
    }
  };
  const runtime = yield* makeRuntime({
    generation: session.generation,
    environment: options.environment,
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
      description: execDescription(raw),
      constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/s" } },
    },
  ]);
  if (!currentSystem) {
    return yield* Effect.fail(new Error("Missing system prompt"));
  }
  const initial = currentSystem;
  if (JSON.stringify(previous) !== JSON.stringify(initial)) {
    yield* session.append(initial);
  }
  const cache = makeCacheStats();
  const listeners = new Set<Listener>();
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

  async function loop(
    input: UserMessage["content"],
    signal: AbortSignal,
    run: Run,
  ): Promise<Outcome> {
    let phase: "compaction_error" | "provider_error" = "provider_error";
    let streamed = false;
    const generate = makeGenerate(options, cache, signal, run, () => {
      streamed = true;
    });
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
        { model, generate },
        session.context,
        messages(),
        retryNotice ?? notices.pending(),
        retryNotice !== undefined,
      );
      signal.throwIfAborted();
      if (replacement) {
        await persist(session.append(replacement));
        run.compacted();
      }
      phase = "provider_error";
      return !!replacement;
    }
    async function infer() {
      await replace();
      const base = messages();
      const target = Math.min(responseReserve, room(model, base, ""));
      const content = notices.take((text) => room(model, base, text) >= target);
      const notice = { role: "user" as const, content, timestamp: Date.now() };
      if (content) {
        await persist(session.append(notice, true));
      }
      const request = (items: Array<Message>, attempt: number) =>
        generate(normalizeContext({ messages: content ? [...items, notice] : items }), attempt);
      streamed = false;
      const reply = await request(base, 1);
      if (
        !streamed &&
        !reply.content.length &&
        isContextOverflow(reply, model.contextWindow) &&
        (await replace(content))
      ) {
        return request(messages(), 2);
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
      const truncated = reply.stopReason === "length";
      if (calls.length) {
        const current = newBatch(model.contextWindow, observationBudget(model, initial, reply));
        current.pending = calls.length;
        batch = current;
        if (steering.length || notices.pending()) {
          wake();
        }
        const results = await Promise.all(
          calls.map(async (call) => {
            if (!truncated) {
              run.emit({ type: "tool_start", id: call.id });
            }
            const result = await execute(
              call,
              current,
              signal,
              truncated ? "Incomplete response. Tool was not executed." : undefined,
            );
            if (!truncated) {
              const details = result.details;
              const executionId =
                details && typeof details === "object" && "id" in details ? details.id : undefined;
              run.emit({
                type: "tool_end",
                id: call.id,
                isError: result.isError,
                ...(typeof executionId === "number" && { executionId }),
              });
            }
            return result;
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
      if (truncated || (!calls.length && !steering.length)) {
        return { reason: truncated ? "length" : "completed", text: contentText(reply.content) };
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
        listeners.clear();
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
      const run = trackRun(session, model, store, listeners, timeoutMs);
      async function drive() {
        await run.begin();
        let outcome: Outcome;
        try {
          outcome = controller.signal.aborted
            ? { reason: "aborted" }
            : await loop(input, controller.signal, run);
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
    subscribe(this: void, listener: Listener) {
      if (closed) {
        throw new Error("Harness closed");
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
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
