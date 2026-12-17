import { Agent, type AgentOptions, type AgentTool } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { Deferred, Effect } from "effect";
import { CapacityExceeded, ManagementBusy } from "../execution/admission.js";
import type { Limits } from "../execution/supervisor.js";
import type { Bindings } from "../quickjs/backend.js";
import { makeSession, type SessionEvent } from "../session.js";
import { makeObserver, newBatch } from "./observe.js";
import { execDescription, patchDescription, systemPrompt } from "./prompt.js";
import { openTranscript } from "./transcript.js";

const execParameters = obj(
  {
    code: str({ description: "JavaScript async function body." }),
    waitMs: opt(
      int({
        minimum: 0,
        maximum: 30000,
        description: "Maximum observation time in ms, default 1000. Waiting never cancels work.",
      }),
    ),
    management: opt(
      bool({
        description:
          "If normal slots are full, set true to use a reserved, time-limited slot. It can inspect, cancel or release existing work but cannot launch new work.",
      }),
    ),
  },
  { open: false },
);

const patchParameters = obj(
  {
    patch: str({
      description: "Complete patch text, including the Begin and End Patch markers.",
    }),
  },
  { open: false },
);

interface Options extends Pick<AgentOptions, "streamFn" | "getApiKey"> {
  model: Model<string>;
  systemPrompt?: string;
  /** Create a new, private JSONL file for this run. Includes model and tool output. */
  transcriptPath?: string;
  limits?: Limits;
  bindings?: Bindings;
}

export const makeHarness = Effect.fn("makeHarness")(function* (options: Options) {
  const record =
    options.transcriptPath === undefined
      ? undefined
      : yield* openTranscript(options.transcriptPath);
  let batch = newBatch();
  const notices: SessionEvent[] = [];
  let pressure: Extract<SessionEvent, { type: "capacityPressure" }> | undefined;
  let dropped = 0;
  const wake = () => Deferred.doneUnsafe(batch.wake, Effect.void);
  const session = yield* makeSession(
    options.limits,
    (event) => {
      if (event.type === "capacityPressure") pressure = event;
      else if (notices.length < 8) notices.push(event);
      else dropped++;
      wake();
    },
    record,
  );
  const observe = makeObserver(session, options.model.input.includes("image"));
  function submit(
    start: ReturnType<typeof session.evaluate>,
    waitMs: number,
    signal?: AbortSignal,
  ) {
    const current = batch;
    const deadline = performance.now() + waitMs;
    const work = start.pipe(
      Effect.mapError((error) => {
        if (error instanceof CapacityExceeded)
          return new Error(
            "Capacity full. Use exec with management: true to list or cancel executions.",
          );
        if (error instanceof ManagementBusy)
          return new Error(
            "Management slot busy. Retry after the current management execution ends.",
          );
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
    description: execDescription,
    execute(_, { code, waitMs = 1000, management }, signal) {
      const start = management
        ? session.manage(code)
        : session.evaluate({ code }, options.bindings);
      return submit(start, waitMs, signal);
    },
  };
  const patch: AgentTool<typeof patchParameters> = {
    name: "apply_patch",
    label: "Apply patch",
    description: patchDescription,
    parameters: patchParameters,
    executionMode: "sequential",
    execute(_, { patch }, signal) {
      // Pass source text as data so quotes and template literals survive verbatim.
      return submit(
        session.evaluate({ code: "return apply_patch(input)", input: patch }),
        1000,
        signal,
      );
    },
  };

  const agent = new Agent({
    initialState: {
      model: options.model,
      systemPrompt: options.systemPrompt ?? systemPrompt,
      tools: [exec, patch],
    },
    streamFn: options.streamFn,
    ...(options.getApiKey && { getApiKey: options.getApiKey }),
    steeringMode: "all",
    toolExecution: "parallel",
    async transformContext(messages) {
      batch = newBatch();
      if (agent.hasQueuedMessages()) wake();
      if (!notices.length && !pressure) return messages;
      // Notices only reach the next request. Pi does not emit message events for them.
      const content =
        "Execution notices (data from running work): " +
        JSON.stringify({ events: notices.splice(0), pressure, dropped });
      pressure = undefined;
      dropped = 0;
      const notice = { role: "user" as const, content, timestamp: Date.now() };
      if (record) await Effect.runPromise(record({ ...notice, transient: true }));
      return [...messages, notice];
    },
  });
  if (record) {
    for (const message of agent.state.messages) yield* record(message);
    agent.subscribe((event) => {
      if (event.type === "message_end") return Effect.runPromise(record(event.message));
    });
  }
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      agent.abort();
      if (record) await agent.waitForIdle();
    }),
  );
  return {
    session,
    prompt: agent.prompt.bind(agent),
    subscribe: agent.subscribe.bind(agent),
    abort: () => agent.abort(),
    steer(content: string) {
      agent.steer({ role: "user", content, timestamp: Date.now() });
      wake();
    },
  };
});
