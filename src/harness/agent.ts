import { contentText, createInitialSystemMessage, normalizeContext } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { Deferred, Effect, Predicate } from "effect";
import { summary as mcpSummary } from "../mcp/discovery.js";
import { makeRegistry } from "../mcp/registry.js";
import type { McpServer } from "../mcp/client.js";
import type { Environment } from "../environment.js";
import type { Limits } from "../execution/supervisor.js";
import { discoveryGuide } from "../quickjs/api.js";
import { historyBindings } from "../quickjs/history.js";
import type { Outcome } from "../session/runs.js";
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
import { makeRunControl, persist } from "./run.js";
import type { Run } from "./run.js";

export interface AgentConfig extends Provider {
  systemPrompt?: string;
  sessionId?: string;
  limits?: Limits;
  /** Trusted stdio or Streamable HTTP MCP servers keyed by exact, case-sensitive aliases. */
  mcpServers?: Readonly<Record<string, McpServer>>;
}

export interface HarnessOptions extends AgentConfig {
  store: SessionStore;
  environment: Environment;
  loadSections?: Effect.Effect<Record<string, string>, Error>;
}

export const makeHarness = Effect.fn("makeHarness")(function* (options: HarnessOptions) {
  const { store, environment, model } = options;
  const session = yield* store.open(options.sessionId);
  const bindings = historyBindings(store, session.id);
  const notices = makeNotices();
  let batch: Batch | undefined;
  const wake = () => {
    if (batch) {
      Deferred.doneUnsafe(batch.wake, Effect.void);
    }
  };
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
  const { compat } = model;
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

  async function loop(input: UserMessage["content"], run: Run): Promise<Outcome> {
    const { signal } = run;
    let phase: "compaction_error" | "provider_error" = "provider_error";
    const generate = makeGenerate(options, cache, run);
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
      for (const message of run.takeSteering()) {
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
        const current = newBatch(
          model.contextWindow,
          observationBudget(model, initial, reply),
          calls.length,
        );
        batch = current;
        if (run.hasSteering() || notices.pending()) {
          wake();
        }
        const results = await Promise.all(calls.map((call) => execute(call, current, run))).finally(
          () => {
            batch = undefined;
          },
        );
        for (const result of results) {
          await persist(session.append(result));
        }
      }
      if (signal.aborted) {
        return { reason: "aborted" };
      }
      if (!calls.length && !run.hasSteering()) {
        return { reason: "completed", text: contentText(reply.content) };
      }
    }
  }

  const controls = yield* makeRunControl(session, model, store, loop, wake);
  return { runtime, store, sessionId: session.id, cacheStats: cache.snapshot, ...controls };
});
