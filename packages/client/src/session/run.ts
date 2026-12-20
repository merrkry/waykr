import type { Progress } from "./events.js";
import type { RunResult } from "./records.js";

export interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Events are delivered in order. A failure detaches this callback.
   * Cancellation stops waiting for it. The run result is authoritative. */
  onEvent?: (event: RunEvent) => void | Promise<void>;
}

export type RunEvent = Progress & { runId: string; sessionId: string };

/** Submissions wait in FIFO order. timeoutMs starts with the run.
 * Use signal to cancel an individual submission while it is queued. */
export interface SubmitOptions extends RunOptions {
  /** A case-sensitive key scoped to this session. Retries reuse the original input. */
  idempotencyKey?: string;
}

export interface Receipt {
  messageId: string;
  runId: string;
}

export interface Submission extends Receipt {
  /** Present for a new run. For a stored receipt, query getRun(runId). */
  completion?: Promise<RunResult>;
}
