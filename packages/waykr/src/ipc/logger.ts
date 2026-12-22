import type { HostActivityEvent } from "@waykr/agent";

export interface ActivitySink {
  write(chunk: string, callback?: (error?: Error | null) => void): boolean;
  once?(event: "drain" | "close", listener: () => void): void;
  on?(event: "error", listener: (error: Error) => void): void;
}

export interface ActivityLoggerOptions {
  /** Maximum buffered records while the destination applies backpressure. Default 256. */
  maxRecords?: number;
  /** Maximum buffered UTF-8 bytes while the destination applies backpressure. Default 64 KiB. */
  maxBytes?: number;
}

/** Non-blocking bounded NDJSON logger for supervisor execution activity.
 * Slow or failing destinations drop records and emit a summary count once
 * capacity returns, without ever stalling or failing an execution. */
export function makeActivityLogger(
  sink: ActivitySink,
  { maxRecords = 256, maxBytes = 64 * 1024 }: ActivityLoggerOptions = {},
) {
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) {
    throw new RangeError("Expected positive maxRecords");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 128) {
    throw new RangeError("Expected maxBytes of at least 128");
  }
  const queue: Array<{ line: string; bytes: number }> = [];
  let queuedBytes = 0;
  let dropped = 0;
  let totalDropped = 0;
  let written = 0;
  let waitingDrain = false;
  let broken = false;
  const flushWaiters = new Set<() => void>();

  function isFlushed() {
    return broken || (!waitingDrain && queue.length === 0 && dropped === 0);
  }

  function notifyFlushed() {
    if (!isFlushed()) {
      return;
    }
    for (const resolve of flushWaiters) {
      resolve();
    }
    flushWaiters.clear();
  }

  function markBroken() {
    broken = true;
    waitingDrain = false;
    const lost = queue.length;
    queue.length = 0;
    queuedBytes = 0;
    dropped += lost;
    totalDropped += lost;
    notifyFlushed();
  }

  sink.on?.("error", markBroken);
  sink.once?.("close", markBroken);

  function writeLine(line: string, countWritten: boolean): boolean {
    try {
      const ok = sink.write(line, (error) => {
        if (error) {
          dropped++;
          totalDropped++;
          markBroken();
        }
      });
      if (countWritten) {
        written++;
      }
      if (!ok) {
        waitingDrain = true;
        sink.once?.("drain", () => {
          waitingDrain = false;
          drain();
          notifyFlushed();
        });
        return false;
      }
      return true;
    } catch {
      dropped++;
      totalDropped++;
      markBroken();
      return false;
    }
  }

  function drain() {
    if (broken || waitingDrain) {
      return;
    }
    while (!broken && !waitingDrain) {
      if (dropped > 0) {
        const notice = JSON.stringify({
          type: "log_dropped",
          timestamp: Date.now(),
          dropped,
        });
        dropped = 0;
        if (!writeLine(notice + "\n", false)) {
          return;
        }
      }
      const next = queue.shift();
      if (!next) {
        notifyFlushed();
        return;
      }
      queuedBytes -= next.bytes;
      if (!writeLine(next.line, true)) {
        return;
      }
    }
  }

  function flush(timeoutMs = 5000): Promise<void> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
      throw new RangeError("Expected nonnegative timeoutMs");
    }
    drain();
    if (isFlushed() || !sink.once || timeoutMs === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        flushWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      flushWaiters.add(finish);
    });
  }

  function log(event: HostActivityEvent) {
    const line = JSON.stringify(event) + "\n";
    const bytes = Buffer.byteLength(line);
    if (broken) {
      dropped++;
      totalDropped++;
      return;
    }
    if (!waitingDrain && !queue.length && dropped === 0) {
      writeLine(line, true);
      return;
    }
    if (queue.length >= maxRecords || queuedBytes + bytes > maxBytes) {
      dropped++;
      totalDropped++;
      return;
    }
    queue.push({ line, bytes });
    queuedBytes += bytes;
    drain();
  }

  return {
    log,
    drain,
    flush,
    stats: () => ({
      written,
      dropped: totalDropped,
      queued: queue.length,
    }),
  };
}
