import { contentText, createInitialSystemMessage, normalizeContext } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { SessionError } from "@waykr/client/contract";
import type { Outcome } from "@waykr/client/contract";
import { Deferred, Effect, Exit, Predicate, Scope } from "effect";
import { summary as mcpSummary } from "../mcp/discovery.js";
import { makeRegistry } from "../mcp/registry.js";
import type { McpServer } from "../mcp/client.js";
import type { Resources } from "../resources.js";
import type { Environment } from "../environment.js";
import type { ExecutionActivity, Limits } from "../execution/supervisor.js";
import { historyBindings } from "../quickjs/history.js";
import { contextCompatibility, handoffNotice } from "../session/messages.js";
import type { Handoff } from "../session/messages.js";
import type { Session, SessionStore } from "../session/store.js";
import { agentMessageId, toolId } from "../session/transcript.js";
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
import { makeRunControl, persist } from "./run.js";
import type { Run } from "./run.js";

export interface SwitchTarget {
  model: Model<Api>;
  chatGPT?: Provider["chatGPT"];
  inference?: Provider["inference"];
  /** Required when the target model cannot reuse the active context, or to start a fresh window. */
  handoff?: boolean;
  /** Keep the live supervisor across a handoff when true (default). Set false for a fresh supervisor. */
  preserveSupervisor?: boolean;
  reason?: string;
}

export interface SwitchOutcome {
  readonly mode: "switched" | "handoff";
  readonly supervisorTransferred: boolean;
  readonly throughSequence?: number;
}

function supportsRaw(model: Model<Api>) {
  const { compat } = model;
  return !!(compat && "supportsOpenAIGrammarTools" in compat && compat.supportsOpenAIGrammarTools);
}

export interface AgentConfig extends Provider {
  systemPrompt?: string;
  limits?: Limits;
  /** Trusted stdio or Streamable HTTP MCP servers keyed by exact, case-sensitive aliases. */
  mcpServers?: Readonly<Record<string, McpServer>>;
}

export interface HarnessOptions extends AgentConfig {
  resources?: Resources | undefined;
  store: SessionStore;
  session: Session;
  environment: Environment;
  onActivity?: ((event: ExecutionActivity) => void) | undefined;
  loadSections?: Effect.Effect<Record<string, string>, Error>;
}

export const makeHarness = Effect.fn("makeHarness")(function* (options: HarnessOptions) {
  const { store, session, environment } = options;
  const harnessScope = yield* Effect.scope;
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
  const openRuntime = (generation: number) =>
    Effect.gen(function* () {
      const childScope = yield* Scope.fork(harnessScope);
      const next = yield* makeRuntime({
        mcp,
        generation,
        resources: options.resources,
        environment,
        limits: options.limits,
        onActivity: options.onActivity,
        publish(event) {
          notices.publish(event);
          wake();
        },
      }).pipe(
        Scope.provide(childScope),
        Effect.onError((cause) => Scope.close(childScope, Exit.failCause(cause))),
      );
      return { runtime: next, scope: childScope };
    });

  let { runtime, scope: runtimeScope } = yield* openRuntime(session.generation);
  let provider: Provider = {
    model: options.model,
    models: options.models,
    chatGPT: options.chatGPT,
    ...(options.inference !== undefined && { inference: options.inference }),
  };
  let raw = supportsRaw(provider.model);
  let images = provider.model.input.includes("image");
  let execute = makeTools(
    runtime,
    bindings,
    () => raw,
    () => images,
  );
  const previous = session.context.initial;
  const prompt = typeof previous?.content === "string" ? previous.content : systemPrompt;

  function buildSystem(targetModel: Model<Api>, reservedSlotTimeoutMs: number) {
    const built = createInitialSystemMessage(options.systemPrompt ?? prompt, [
      {
        name: "exec",
        parameters: execParameters,
        description: execDescription({
          raw: supportsRaw(targetModel),
          images: targetModel.input.includes("image"),
          mcp: !!mcp,
          reservedSlotTimeoutMs,
        }),
        constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/s" } },
      },
    ]);
    if (!built) {
      throw new Error("Missing system prompt");
    }
    return built;
  }

  const readSections = options.loadSections ?? Effect.succeed<Record<string, string>>({});
  const readInitialFor = (targetModel: Model<Api>, reservedSlotTimeoutMs: number) =>
    Effect.map(readSections, (sections) => {
      const base = buildSystem(targetModel, reservedSlotTimeoutMs);
      return Object.keys(sections).length ? { ...base, sections } : base;
    });
  let initial = yield* readInitialFor(provider.model, runtime.reservedSlotTimeoutMs);
  if (JSON.stringify(previous) !== JSON.stringify(initial)) {
    yield* session.append(initial);
  }
  const cache = makeCacheStats();
  function convertToLlm(messages: Array<Message>) {
    // Keep remote descriptions at data priority even when a provider allows
    // mid-conversation system instructions. History records the update's origin.
    const { compat } = provider.model;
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
    const { compaction, handoff, entries } = session.context;
    return convertToLlm([
      initial,
      ...(handoff ? [handoffNotice(session.id, handoff)] : []),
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
      room(provider.model, messages(), text) < Math.min(responseReserve, provider.model.maxTokens)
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
    const model = provider.model;
    let phase: "compaction_error" | "provider_error" = "provider_error";
    const generate = makeGenerate(provider, cache, run);
    async function replace(retryNotice?: string) {
      phase = "compaction_error";
      const replacement = await compact(
        {
          model,
          generate,
          readInitial: () =>
            Effect.runPromise(readInitialFor(model, runtime.reservedSlotTimeoutMs), { signal }),
          activeExecutions: () =>
            Effect.runPromise(
              Effect.map(runtime.list(), (jobs) =>
                jobs
                  .filter((job) => job.status === "running")
                  .slice(0, 16)
                  .map(({ id, parentId, label, kind, status }) => ({
                    id,
                    ...(parentId !== undefined && { parentId }),
                    ...(label !== undefined && { label }),
                    kind,
                    status,
                  })),
              ),
              { signal },
            ),
        },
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
      }
      phase = "provider_error";
      return !!replacement;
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

  const { withExclusive, ...controls } = yield* makeRunControl(
    session,
    () => provider.model,
    store,
    loop,
    wake,
  );

  function switchModel(target: SwitchTarget): Promise<SwitchOutcome> {
    return withExclusive(async (isClosed) => {
      const compatibility = contextCompatibility(session.context, target.model);
      if (!compatibility.compatible && !target.handoff) {
        throw new SessionError({ code: "incompatibleModel" });
      }
      const nextRaw = supportsRaw(target.model);
      const nextImages = target.model.input.includes("image");
      const nextInference = target.inference !== undefined ? target.inference : provider.inference;
      const nextProvider: Provider = {
        model: target.model,
        models: provider.models,
        chatGPT: target.chatGPT,
        ...(nextInference !== undefined && { inference: nextInference }),
      };
      if (target.handoff) {
        const preserveSupervisor = target.preserveSupervisor ?? true;
        let nextRuntime = runtime;
        let nextScope = runtimeScope;
        if (!preserveSupervisor) {
          if (isClosed()) {
            throw new Error("Harness closed");
          }
          const generation = await Effect.runPromise(store.allocateGeneration());
          if (isClosed()) {
            throw new Error("Harness closed");
          }
          const opened = await Effect.runPromise(openRuntime(generation));
          nextRuntime = opened.runtime;
          nextScope = opened.scope;
        }
        let freshInitial;
        let event: Handoff;
        try {
          freshInitial = await Effect.runPromise(
            readInitialFor(target.model, nextRuntime.reservedSlotTimeoutMs),
          );
          if (isClosed()) {
            throw new Error("Harness closed");
          }
          const reason =
            target.reason ?? (!compatibility.compatible ? compatibility.reason : undefined);
          event = {
            role: "handoff",
            timestamp: Date.now(),
            throughSequence: session.sequence,
            fromProvider: provider.model.provider,
            fromModel: provider.model.id,
            toProvider: target.model.provider,
            toModel: target.model.id,
            supervisorTransferred: preserveSupervisor,
            ...(reason !== undefined && { reason }),
          };
          await persist(session.append(event, freshInitial));
        } catch (error) {
          if (!preserveSupervisor) {
            await Effect.runPromise(Scope.close(nextScope, Exit.void));
          }
          throw error;
        }
        if (!preserveSupervisor) {
          const previousScope = runtimeScope;
          runtime = nextRuntime;
          runtimeScope = nextScope;
          execute = makeTools(
            runtime,
            bindings,
            () => raw,
            () => images,
          );
          await Effect.runPromise(Scope.close(previousScope, Exit.void));
        }
        provider = nextProvider;
        raw = nextRaw;
        images = nextImages;
        initial = freshInitial;
        return {
          mode: "handoff",
          supervisorTransferred: preserveSupervisor,
          throughSequence: event.throughSequence,
        };
      }

      const freshInitial = await Effect.runPromise(
        readInitialFor(target.model, runtime.reservedSlotTimeoutMs),
      );
      if (isClosed()) {
        throw new Error("Harness closed");
      }
      if (JSON.stringify(initial) !== JSON.stringify(freshInitial)) {
        await persist(session.append(freshInitial));
      }
      provider = nextProvider;
      raw = nextRaw;
      images = nextImages;
      initial = freshInitial;
      return { mode: "switched", supervisorTransferred: true };
    });
  }

  return {
    get runtime() {
      return runtime;
    },
    store,
    sessionId: session.id,
    cacheStats: cache.snapshot,
    switchModel,
    ...executionControls(
      () => runtime,
      () => batch,
    ),
    ...controls,
  };
});
