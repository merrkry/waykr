import { contentText, createInitialSystemMessage, normalizeContext } from "@earendil-works/pi-ai";
import { estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type { Message } from "@earendil-works/pi-ai";
import type { Outcome } from "@waykr/client/contract";
import { Deferred, Effect, Predicate } from "effect";
import type { Diagnose } from "../diagnostics.js";
import { summary as mcpSummary } from "../mcp/discovery.js";
import { makeRegistry } from "../mcp/registry.js";
import type { McpServer } from "../mcp/client.js";
import type { Resources } from "../resources.js";
import type { Environment } from "../environment.js";
import type { Limits } from "../execution/supervisor.js";
import { historyBindings } from "../quickjs/history.js";
import type { Session, SessionStore } from "../session/store.js";
import { agentMessageId, toolId } from "../session/transcript.js";
import type { RuntimeOptions } from "../runtime.js";
import { makeRuntime } from "../runtime.js";
import { executionControls } from "./executions.js";
import { makeCacheStats } from "./cache.js";
import { compact, observationBudget, responseReserve, room, summaryMessage } from "./compaction.js";
import { execParameters } from "./exec.js";
import { makeNotices } from "./notices.js";
import { newBatch } from "./presentation.js";
import type { Batch } from "./presentation.js";
import { execDescription, systemPrompt } from "./prompt.js";
import { makeGenerate } from "./provider.js";
import type { Provider } from "../providers.js";
import { makeTools } from "./tools.js";
import { emptyUsage, makeRunControl, persist } from "./run.js";
import type { Run } from "./run.js";

export interface AgentConfig extends Provider {
  systemPrompt?: string;
  limits?: Limits;
  /** Trusted stdio or Streamable HTTP MCP servers keyed by exact, case-sensitive aliases. */
  mcpServers?: Readonly<Record<string, McpServer>>;
}

export interface HarnessOptions extends AgentConfig {
  resources?: Resources | undefined;
  diagnose?: Diagnose | undefined;
  trace?: RuntimeOptions["trace"];
  store: SessionStore;
  session: Session;
  environment: Environment;
  loadSections?: Effect.Effect<Record<string, string>, Error>;
}

export const makeHarness = Effect.fn("makeHarness")(function* (options: HarnessOptions) {
  const { store, session, environment, model } = options;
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
      ? yield* makeRegistry(options.mcpServers, environment)
      : undefined;
  const runtime = yield* makeRuntime({
    mcp,
    generation: session.generation,
    resources: options.resources,
    trace: options.trace,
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
  const images = model.input.includes("image");
  const execute = makeTools(runtime, bindings, raw, images);
  const previous = session.context.initial;
  const prompt = typeof previous?.content === "string" ? previous.content : systemPrompt;
  const currentSystem = createInitialSystemMessage(options.systemPrompt ?? prompt, [
    {
      name: "exec",
      parameters: execParameters,
      description: execDescription({
        raw,
        images,
        mcp: !!mcp,
        reservedSlotTimeoutMs: runtime.reservedSlotTimeoutMs,
      }),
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

  function messages() {
    const { compaction, entries } = session.context;
    return convertToLlm([
      initial,
      ...(compaction ? [summaryMessage(compaction)] : []),
      ...entries.map((e) => e.message),
    ]);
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

  async function loop(run: Run): Promise<Outcome> {
    const { signal } = run;
    let phase: "compaction_error" | "provider_error" = "provider_error";
    const generate = makeGenerate(options, cache, run);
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
        const sequence = await persist(
          session.append(replacement.event, changed ? replacement.initial : undefined),
        );
        initial = replacement.initial;
        await run.compacted(sequence);
        phase = "provider_error";
        return changed ? 0 : estimateMessageTokens(initial);
      }
      phase = "provider_error";
    }
    async function infer() {
      const sharedTokens = await replace();
      await updateServers();
      const base = messages();
      const target = Math.min(responseReserve, room(model, base, ""));
      const content = notices.take((text) => room(model, base, text) >= target);
      const notice = { role: "user" as const, content, timestamp: Date.now() };
      if (content) {
        await persist(session.append({ ...notice, role: "notice" }));
      }
      const noticeTokens = estimateTextTokens(content);
      const request = (items: Array<Message>, attempt: number, shared: number | undefined) =>
        generate(
          normalizeContext({ messages: content ? [...items, notice] : items }),
          {
            purpose: "conversation",
            attempt,
          },
          shared === undefined
            ? { phase: "append", noticeTokens }
            : { phase: "post_compaction", sharedTokens: shared, noticeTokens },
        );
      const first = await request(base, 1, sharedTokens);
      let { reply } = first;
      if (
        !first.streamed &&
        !reply.content.length &&
        isContextOverflow(reply, model.contextWindow)
      ) {
        const retry = await replace(content);
        if (retry !== undefined) {
          reply = (await request(messages(), 2, retry)).reply;
        }
      }
      // Pi uses the last reply's usage to size the next prompt. A one-shot
      // notice is absent from that prefix. Keep the billed usage on the
      // request, but let Pi estimate the retained messages as on resume.
      return content ? { ...reply, usage: emptyUsage() } : reply;
    }
    for (;;) {
      if (signal.aborted) {
        return { reason: "aborted" };
      }
      await run.flushSteering();
      if (signal.aborted) {
        return { reason: "aborted" };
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
      const sequence = await persist(session.append(reply));
      const text = contentText(reply.content);
      if (text) {
        await run.emit({ type: "agent_message", messageId: agentMessageId(sequence), text });
      }
      if (reply.stopReason === "length") {
        return { reason: "length", text };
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
        const results = await Promise.all(
          calls.map((call, index) => execute(call, current, run, toolId(sequence, index))),
        ).finally(() => {
          batch = undefined;
        });
        for (const result of results) {
          await persist(session.append(result));
        }
      }
      if (signal.aborted) {
        return { reason: "aborted" };
      }
      if (!calls.length && !run.hasSteering()) {
        return { reason: "completed", text };
      }
    }
  }

  const controls = yield* makeRunControl(session, model, store, loop, wake, options.diagnose);
  return {
    runtime,
    store,
    sessionId: session.id,
    cacheStats: cache.snapshot,
    ...executionControls(runtime, () => batch),
    ...controls,
  };
});
