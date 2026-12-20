import type { Effect } from "effect";
import type { makeLocalAgent } from "../agent.js";
import { SessionError } from "./error.js";
import type { RunRecord, RequestRecord } from "./records.js";
import type { Session } from "./store.js";

export interface DetachedOptions {
  /** Maximum sessions retained without a controller, default 8. Zero disables detach. */
  maxSessions?: number;
  /** Time to keep the environment after the last run and queued prompt, default 5 minutes. */
  idleTimeoutMs?: number;
}

type Live = Effect.Success<ReturnType<typeof makeLocalAgent>> & {
  cwd: string;
  transcript: Session["transcript"];
  getRun: (id: string) => Promise<RunRecord | undefined>;
  getRequests: (
    id: string,
    after?: number,
    limit?: number,
  ) => Promise<ReadonlyArray<RequestRecord>>;
  close: () => Promise<void>;
};

export interface Agent
  extends
    Pick<
      Live,
      | "sessionId"
      | "cwd"
      | "run"
      | "submit"
      | "steer"
      | "abort"
      | "cacheStats"
      | "getRun"
      | "getRequests"
      | "close"
    >,
    AsyncDisposable {
  /** Snapshot of retained conversation history at the time of this call. */
  transcript: Live["transcript"];
  currentRunId(): Promise<string | undefined>;
  /** Wait for a live run or read its stored outcome. Text is available via transcript(). */
  waitForRun(runId: string): Promise<RunRecord | undefined>;
  /** Release control, callbacks and cancellation signals. Work and deadlines continue.
   * Disposing this handle afterwards has no effect on a subsequent attachment. */
  detach(): Promise<void>;
}

interface Entry {
  live: Live;
  timer?: NodeJS.Timeout;
}

export function makeHandles({ maxSessions = 8, idleTimeoutMs = 300_000 }: DetachedOptions = {}) {
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 0) {
    throw new RangeError("Expected a nonnegative detached session limit");
  }
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 2_147_483_647) {
    throw new RangeError("Expected a positive detached session timer interval");
  }
  const retained = new Map<string, Entry>();
  let closed = false;

  function acquire(live: Live): Agent {
    const { sessionId, cwd } = live;
    let released: Promise<void> | undefined;
    function current() {
      if (released || closed) {
        throw new Error("Session handle closed");
      }
      return live;
    }
    const close = () => (released ??= live.close());

    return {
      sessionId,
      cwd,
      async run(input, options) {
        return current().run(input, options);
      },
      async submit(input, options) {
        return current().submit(input, options);
      },
      steer: (content: string) => current().steer(content),
      abort: (runId?: string) => current().abort(runId),
      cacheStats: () => current().cacheStats(),
      transcript: () => current().transcript(),
      async currentRunId() {
        return current().currentRun()?.runId;
      },
      async getRun(runId) {
        return current().getRun(runId);
      },
      async waitForRun(runId) {
        const run = current().currentRun();
        if (run?.runId === runId) {
          await run.done;
        }
        return current().getRun(runId);
      },
      async getRequests(runId, after, limit) {
        return current().getRequests(runId, after, limit);
      },
      async detach() {
        current();
        if (retained.size >= maxSessions) {
          throw new SessionError({ code: "detachLimit" });
        }
        released = Promise.resolve();
        const entry: Entry = { live };
        retained.set(sessionId, entry);
        live.detach(() => {
          if (retained.get(sessionId) !== entry) {
            return;
          }
          entry.timer = setTimeout(() => {
            if (retained.get(sessionId) === entry) {
              retained.delete(sessionId);
              void live
                .close()
                .catch(() => process.stderr.write("Failed to close expired session\n"));
            }
          }, idleTimeoutMs).unref();
        });
      },
      close,
      [Symbol.asyncDispose]: close,
    };
  }

  return {
    acquire,
    /** Reclaim a live session on this host. Never reopens history or reruns a prompt. */
    async attachSession(this: void, id: string) {
      const entry = retained.get(id);
      if (!entry) {
        throw new SessionError({ code: "notFound" });
      }
      retained.delete(id);
      clearTimeout(entry.timer);
      entry.live.attach();
      return acquire(entry.live);
    },
    shutdown() {
      closed = true;
      for (const entry of retained.values()) {
        clearTimeout(entry.timer);
      }
      retained.clear();
    },
  };
}
