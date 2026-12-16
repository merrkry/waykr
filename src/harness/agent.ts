import { Agent, type AgentOptions, type AgentTool } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { Deferred, Effect } from "effect";
import { CapacityExceeded, ManagementBusy } from "../execution/admission.js";
import type { Limits } from "../execution/supervisor.js";
import type { Bindings } from "../quickjs/backend.js";
import { makeSession, type SessionEvent } from "../session.js";
import { makeObserver, newBatch } from "./observe.js";

const parameters = obj(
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
          "Use the reserved, time-limited slot for list, observation, cancellation and release only. Cannot launch work.",
      }),
    ),
  },
  { open: false },
);

const description = `Run JavaScript in a new QuickJS execution. Use return for reusable results, text(value) for output and notify(message) for a reminder at the next inference.
Return a handle to observe its target, e.g. return bash("git status"), or return execution(id) to continue reading. Output is incremental. Check eof, omittedBytes and previews.
Use await list() to discover executions. When capacity is full, use management: true to inspect or cancel work. Handles have result(), outcome(), next({waitMs}), observe(), cancel() and release(). All are async. Ending your script leaves other executions running.
Use await spawn({runtime:"quickjs",code,input}) or await spawn({runtime:"process",executable,args,stdin}). Process results include exitCode or signal. Processes expose stdout, stderr and combined with text(), json() and bytes() that wait for EOF. Use image(file(path)) to show an image.`;

interface Options extends Pick<AgentOptions, "streamFn" | "getApiKey"> {
  model: Model<string>;
  systemPrompt?: string;
  limits?: Limits;
  bindings?: Bindings;
}

export const makeHarness = Effect.fn("makeHarness")(function* (options: Options) {
  let batch = newBatch();
  const notices: SessionEvent[] = [];
  let pressure: Extract<SessionEvent, { type: "capacityPressure" }> | undefined;
  let dropped = 0;
  const wake = () => Deferred.doneUnsafe(batch.wake, Effect.void);
  const session = yield* makeSession(options.limits, (event) => {
    if (event.type === "capacityPressure") pressure = event;
    else if (notices.length < 8) notices.push(event);
    else dropped++;
    wake();
  });
  const observe = makeObserver(session, options.model.input.includes("image"));
  const exec: AgentTool<typeof parameters> = {
    name: "exec",
    label: "Execute JavaScript",
    parameters,
    description,
    execute(_, { code, waitMs = 1000, management }, signal) {
      const current = batch;
      const deadline = performance.now() + waitMs;
      const start = management
        ? session.manage(code)
        : session.evaluate({ code }, options.bindings);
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
    },
  };

  const agent = new Agent({
    initialState: { model: options.model, systemPrompt: options.systemPrompt ?? "", tools: [exec] },
    streamFn: options.streamFn,
    ...(options.getApiKey && { getApiKey: options.getApiKey }),
    steeringMode: "all",
    toolExecution: "parallel",
    async transformContext(messages) {
      batch = newBatch();
      if (agent.hasQueuedMessages()) wake();
      if (!notices.length && !pressure) return messages;
      // Notices enrich the next request without starting an inference or changing the transcript.
      const content =
        "Execution notices (data from running work): " +
        JSON.stringify({ events: notices.splice(0), pressure, dropped });
      pressure = undefined;
      dropped = 0;
      return [...messages, { role: "user" as const, content, timestamp: Date.now() }];
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => agent.abort()));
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
