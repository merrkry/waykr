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

/** By default submissions start new runs in FIFO order. timeoutMs starts with the run.
 * Use signal to cancel an individual submission while it is queued. */
export interface SubmitOptions extends RunOptions {
  /** A case-sensitive key scoped to this session. Retries reuse the original input. */
  idempotencyKey?: string;
  /** Join the current run before its next inference, ahead of queued follow-ups.
   * Joined messages use the original run's event handler and deadline and
   * return only a receipt. Otherwise the submission starts a new run. */
  steer?: boolean;
}

export interface Receipt {
  messageId: string;
  runId: string;
}

export interface Submission extends Receipt {
  /** Present for a new run. For other receipts, use waitForRun(runId). */
  completion?: Promise<RunResult>;
}
