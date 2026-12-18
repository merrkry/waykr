import { contentText, createInitialSystemMessage, normalizeContext } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { Deferred, Effect, FileSystem } from "effect";
import type { Environment } from "../environment.js";
import type { Limits } from "../execution/supervisor.js";
import type { Bindings } from "../quickjs/backend.js";
import { historyBindings } from "../quickjs/history.js";
import { openSessionStore } from "../session/store.js";
import type { SessionStore } from "../session/store.js";
import { makeRuntime } from "../runtime.js";
import { makeCacheStats } from "./cache.js";
import { compact, room, summaryMessage } from "./compaction.js";
import { execParameters } from "./exec.js";
import { newBatch } from "./observe.js";
import type { Batch } from "./observe.js";
import { execDescription, systemPrompt } from "./prompt.js";
import { makeGenerate } from "./provider.js";
import type { Provider } from "./provider.js";
import { makeTools } from "./tools.js";
import { makeNotices } from "./notices.js";

export interface HarnessOptions extends Provider {
  systemPrompt?: string;
  store?: SessionStore;
  sessionId?: string;
  environment?: Environment;
  limits?: Limits;
  bindings?: Bindings;
}

type Outcome =
  | { reason: "completed" | "length"; text: string }
  | { reason: "provider_error" | "compaction_error"; error: string }
  | { reason: "aborted" };

type Event = { type: "text_delta"; text: string } | { type: "tool_start" | "tool_end"; id: string };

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
  const listeners = new Set<(event: Event) => void>();
  function emit(event: Event) {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        listeners.delete(listener);
      }
    }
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

  async function loop(input: UserMessage["content"], signal: AbortSignal): Promise<Outcome> {
    let phase: "compaction_error" | "provider_error" = "provider_error";
    let streamed = false;
    const generate = makeGenerate(options, cache, signal, (text) => {
      streamed = true;
      emit({ type: "text_delta", text });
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
        retryNotice === undefined ? notices.pending : () => retryNotice,
        retryNotice !== undefined,
      );
      signal.throwIfAborted();
      if (replacement) {
        await Effect.runPromise(session.append(replacement));
      }
      phase = "provider_error";
      return !!replacement;
    }
    async function infer() {
      await replace();
      const base = messages();
      const target = Math.min(1024, room(model, base, ""), model.maxTokens);
      const content = notices.take((text) => room(model, base, text) >= target);
      const notice = { role: "user" as const, content, timestamp: Date.now() };
      if (content) {
        await Effect.runPromise(session.append(notice, true));
      }
      const request = (items: Array<Message>) =>
        generate(normalizeContext({ messages: content ? [...items, notice] : items }));
      streamed = false;
      const reply = await request(base);
      if (
        !streamed &&
        !reply.content.length &&
        isContextOverflow(reply, model.contextWindow) &&
        (await replace(content))
      ) {
        return request(messages());
      }
      return reply;
    }
    signal.throwIfAborted();
    await Effect.runPromise(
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
      for (const message of steering.splice(0)) {
        await Effect.runPromise(session.append(message));
      }
      let reply;
      try {
        reply = await infer();
      } catch (error) {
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
        reply.stopReason === "error" ||
        reply.stopReason === "pending" ||
        reply.stopReason === "deferred" ||
        (reply.stopReason === "toolUse" && !calls.length)
      ) {
        return {
          reason: "provider_error",
          error: reply.errorMessage ?? "Unexpected provider response: " + reply.stopReason,
        };
      }
      await Effect.runPromise(session.append(reply));
      const truncated = reply.stopReason === "length";
      if (calls.length) {
        // The newest exchange must fit even after the rest has been summarized.
        const tokens =
          model.contextWindow -
          estimateMessageTokens(initial) -
          estimateMessageTokens(reply) -
          4096 -
          Math.min(8192, model.maxTokens, Math.floor(model.contextWindow / 8)) -
          1024;
        const current = newBatch(model.contextWindow, Math.max(0, tokens));
        current.pending = calls.length;
        batch = current;
        if (steering.length || notices.pending()) {
          wake();
        }
        const results = await Promise.all(
          calls.map(async (call) => {
            if (!truncated) {
              emit({ type: "tool_start", id: call.id });
            }
            const result = await execute(
              call,
              current,
              signal,
              truncated ? "Incomplete response. Tool was not executed." : undefined,
            );
            if (!truncated) {
              emit({ type: "tool_end", id: call.id });
            }
            return result;
          }),
        );
        batch = undefined;
        for (const result of results) {
          await Effect.runPromise(session.append(result));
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
  let active: { controller: AbortController; done: Promise<Outcome> } | undefined;
  let closed = false;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      active?.controller.abort();
      await active?.done;
      listeners.clear();
    }),
  );
  return {
    runtime,
    store,
    sessionId: session.id,
    cacheStats: cache.snapshot,
    run(input: UserMessage["content"]) {
      if (closed || active) {
        return Promise.reject<Outcome>(new Error(closed ? "Harness closed" : "Run already active"));
      }
      const controller = new AbortController();
      const done = loop(input, controller.signal).finally(() => {
        active = undefined;
        batch = undefined;
        steering.length = 0;
      });
      active = { controller, done };
      return done;
    },
    subscribe(listener: (event: Event) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    abort: () => active?.controller.abort(),
    steer(content: string) {
      if (!active || active.controller.signal.aborted) {
        throw new Error("No active run");
      }
      steering.push({ role: "user", content, timestamp: Date.now() });
      wake();
    },
  };
});
