import type { UserMessage } from "@earendil-works/pi-ai";
import { SessionError } from "../session/error.js";
import type { RunResult } from "../session/records.js";
import type { RunOptions } from "./run.js";

/** Submissions wait in FIFO order. timeoutMs starts with the run.
 * Use signal to cancel an individual submission while it is queued. */
export interface SubmitOptions extends RunOptions {
  /** A case-sensitive key scoped to this session. Retries reuse the original input. */
  idempotencyKey?: string;
}

interface Receipt {
  messageId: string;
  runId: string;
}

export interface Submission extends Receipt {
  /** Present for a new run. For a stored receipt, query getRun(runId). */
  completion?: Promise<RunResult>;
}

type Content = UserMessage["content"];

export function snapshot(input: Content) {
  // A single unsigned text block has the same meaning as a string.
  if (typeof input === "string") {
    return input;
  }
  if (input.length === 1 && input[0]?.type === "text" && input[0].textSignature === undefined) {
    return input[0].text;
  }
  return structuredClone(input);
}

export interface Insertion {
  key: string | undefined;
  cancel: () => void;
  accept: (receipt: Receipt) => void;
}

interface Job {
  content: Content;
  options: SubmitOptions;
  result: PromiseWithResolvers<Submission>;
  ready: boolean;
  cancel: () => void;
}

// Reserve FIFO order before looking up keys. A stored receipt can be
// returned immediately, even while a different prompt is running.
export function makeSubmissions(
  find: (key: string) => Promise<Receipt | undefined>,
  busy: () => boolean,
  start: (content: Content, options: RunOptions, insertion: Insertion) => Promise<RunResult>,
  idle: () => void,
) {
  const waiting = new Set<Job>();
  const pending = new Map<string, Promise<Submission>>();

  function forget(job: Job) {
    const key = job.options.idempotencyKey;
    if (key !== undefined && pending.get(key) === job.result.promise) {
      pending.delete(key);
    }
  }

  function remove(job: Job) {
    job.options.signal?.removeEventListener("abort", job.cancel);
    waiting.delete(job);
  }

  function pump() {
    if (busy()) {
      return;
    }
    const job = waiting.values().next().value;
    if (!job) {
      idle();
      return;
    }
    if (!job.ready) {
      return;
    }
    remove(job);
    const { content, options, result } = job;
    const completion = start(content, options, {
      key: options.idempotencyKey,
      cancel: job.cancel,
      accept(receipt) {
        forget(job);
        result.resolve(Object.freeze({ ...receipt, completion }));
      },
    });
    // If the run failed before insertion there is no receipt. Otherwise the
    // caller already has the completion promise, including any late failure.
    void completion.then(
      (outcome) => {
        forget(job);
        if (outcome.reason === "aborted" || outcome.reason === "timeout") {
          result.reject(new DOMException("Prompt cancelled before insertion", "AbortError"));
        } else if (outcome.reason === "storage_error") {
          result.reject(new Error(outcome.error));
        }
      },
      (error: unknown) => {
        forget(job);
        result.reject(error);
        pump();
      },
    );
  }

  async function submit(input: Content, settings: SubmitOptions = {}): Promise<Submission> {
    const options = { ...settings };
    const { idempotencyKey: key, signal } = options;
    signal?.throwIfAborted();
    if (key !== undefined) {
      if (typeof key !== "string" || !/^.{1,255}$/su.test(key)) {
        throw new RangeError("Expected an idempotency key of 1 to 255 characters");
      }
      const previous = pending.get(key);
      if (previous) {
        return previous;
      }
    }
    if (waiting.size >= 64) {
      // A retry of a committed prompt needs no queue slot.
      const receipt = key === undefined ? undefined : await find(key);
      if (receipt) {
        return receipt;
      }
      throw new SessionError({ code: "queueFull" });
    }
    const result = Promise.withResolvers<Submission>();
    const job: Job = {
      content: snapshot(input),
      options,
      result,
      ready: key === undefined,
      cancel() {
        remove(job);
        forget(job);
        result.reject(new DOMException("Prompt cancelled before insertion", "AbortError"));
        pump();
      },
    };
    waiting.add(job);
    signal?.addEventListener("abort", job.cancel, { once: true });
    if (key === undefined) {
      pump();
    } else {
      pending.set(key, result.promise);
      void find(key).then(
        (receipt) => {
          if (receipt) {
            remove(job);
            forget(job);
            result.resolve(receipt);
          } else {
            job.ready = true;
          }
          pump();
        },
        (error: unknown) => {
          remove(job);
          forget(job);
          result.reject(error);
          pump();
        },
      );
    }
    return result.promise;
  }

  return {
    submit,
    pump,
    hasPending: () => waiting.size > 0,
    detach() {
      for (const job of waiting) {
        job.options.signal?.removeEventListener("abort", job.cancel);
        delete job.options.signal;
        delete job.options.onEvent;
      }
    },
    cancel() {
      const queued = [...waiting];
      waiting.clear();
      for (const job of queued) {
        job.cancel();
      }
    },
  };
}
