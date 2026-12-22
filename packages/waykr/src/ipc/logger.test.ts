import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import type { HostActivityEvent } from "@waykr/agent";
import { makeActivityLogger } from "./logger.js";

const parseLine: (line: string) => { type: string; id?: number; dropped?: number } = JSON.parse;
const parseEvent: (line: string) => HostActivityEvent = JSON.parse;

function sample(id: number): HostActivityEvent {
  return {
    type: "execution_started",
    timestamp: 1000 + id,
    sessionId: "00000000-0000-4000-8000-000000000001",
    runId: "run-1",
    id,
    kind: "quickjs",
    status: "running",
  };
}

describe("makeActivityLogger", () => {
  it("writes NDJSON lines directly when the sink is ready", () => {
    const lines: Array<string> = [];
    const logger = makeActivityLogger({
      write(chunk) {
        lines.push(chunk);
        return true;
      },
    });
    logger.log(sample(1));
    logger.log(sample(2));
    expect(lines.map(parseEvent)).toEqual([sample(1), sample(2)]);
    expect(logger.stats()).toEqual({ written: 2, dropped: 0, queued: 0 });
  });

  it("bounds buffering during backpressure and reports dropped records on drain", () => {
    const emitter = new EventEmitter();
    const lines: Array<string> = [];
    let allow = false;
    const logger = makeActivityLogger(
      {
        write(chunk) {
          lines.push(chunk);
          return allow;
        },
        once(event, listener) {
          emitter.once(event, listener);
        },
        on(event, listener) {
          emitter.on(event, listener);
        },
      },
      { maxRecords: 2, maxBytes: 4096 },
    );

    logger.log(sample(1)); // written immediately, triggers backpressure
    logger.log(sample(2)); // queued 1
    logger.log(sample(3)); // queued 2
    logger.log(sample(4)); // dropped 1
    logger.log(sample(5)); // dropped 2
    expect(logger.stats()).toEqual({ written: 1, dropped: 2, queued: 2 });

    allow = true;
    emitter.emit("drain");
    const parsed = lines.map(parseLine);
    expect(parsed.map((item) => item.type)).toEqual([
      "execution_started",
      "log_dropped",
      "execution_started",
      "execution_started",
    ]);
    expect(parsed[1]?.dropped).toBe(2);
    expect(parsed[2]?.id).toBe(2);
    expect(parsed[3]?.id).toBe(3);
    expect(logger.stats()).toEqual({ written: 3, dropped: 2, queued: 0 });
  });

  it("never throws or stalls when the destination fails synchronously or asynchronously", () => {
    const throwing = makeActivityLogger({
      write() {
        throw new Error("disk full");
      },
    });
    expect(() => throwing.log(sample(1))).not.toThrow();
    expect(() => throwing.log(sample(2))).not.toThrow();
    expect(throwing.stats().dropped).toBe(2);

    const emitter = new EventEmitter();
    const failing = makeActivityLogger({
      write() {
        return false;
      },
      once: (event, listener) => emitter.once(event, listener),
      on: (event, listener) => emitter.on(event, listener),
    });
    failing.log(sample(1));
    failing.log(sample(2));
    emitter.emit("error", new Error("EPIPE"));
    failing.log(sample(3));
    expect(failing.stats().dropped).toBe(2);
    expect(failing.stats().queued).toBe(0);
  });

  it("flushes queued records under backpressure before ending the underlying stream", async () => {
    const written: Array<string> = [];
    const stream = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        setTimeout(() => {
          written.push(String(chunk));
          callback();
        }, 5);
      },
    });
    const logger = makeActivityLogger(stream);
    logger.log(sample(1));
    logger.log(sample(2));
    logger.log(sample(3));
    expect(logger.stats().queued).toBe(2);

    await logger.flush();
    await new Promise<void>((done) => {
      stream.once("finish", done);
      stream.end();
    });

    expect(logger.stats()).toEqual({ written: 3, dropped: 0, queued: 0 });
    expect(written.map(parseEvent)).toEqual([sample(1), sample(2), sample(3)]);
  });
});
