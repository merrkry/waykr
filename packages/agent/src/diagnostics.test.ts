import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDiagnostics } from "./diagnostics.js";
import type { DiagnosticEvent, DiagnosticRecord } from "./diagnostics.js";

const start: DiagnosticEvent = {
  type: "execution_start",
  sessionId: "session",
  runId: "run",
  requestIndex: 1,
  toolCallId: "2:0",
  executionId: 1,
  kind: "quickjs",
};

it("bounds a stalled destination and reports overflow after the producer stops", async () => {
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const records: Array<DiagnosticRecord> = [];
  const writer = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* makeDiagnostics(async (record) => {
          records.push(record);
          ready.resolve();
          await resume.promise;
        });
        writer.diagnose(start);
        yield* Effect.promise(() => ready.promise);
        for (let id = 2; id <= 300; id++) {
          writer.diagnose({ ...start, executionId: id });
        }
        expect(records).toHaveLength(1);
        expect(writer.dropped()).toBe(43);
        resume.resolve();
        return writer;
      }),
    ),
  );
  expect(writer.dropped()).toBe(43);
  expect(records.filter((event) => event.type === "diagnostics_dropped")).toEqual([
    expect.objectContaining({ count: 43 }),
  ]);
  expect(
    records.flatMap((event) => (event.type === "execution_start" ? [event.executionId] : [])),
  ).toEqual(Array.from({ length: 257 }, (_, i) => i + 1));
});

it("counts throws and rejections without retrying the failed report in a loop", async () => {
  const records: Array<DiagnosticRecord> = [];
  const writer = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* makeDiagnostics((record) => {
          records.push(record);
          if (records.length === 1) {
            throw new Error("failed");
          }
          if (records.length <= 3) {
            return Promise.reject(new Error("offline"));
          }
        });
        writer.diagnose(start);
        writer.diagnose(start);
        return writer;
      }),
    ),
  );
  expect(writer.dropped()).toBe(2);
  expect(records).toHaveLength(4);
  expect(records.at(-1)).toMatchObject({ type: "diagnostics_dropped", count: 2 });
});

it("aborts a stuck write and counts the undelivered tail at shutdown", async () => {
  let active: AbortSignal | undefined;
  const writer = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* makeDiagnostics((_, signal) => {
          active = signal;
          return new Promise<never>(() => {});
        });
        writer.diagnose(start);
        writer.diagnose(start);
        return writer;
      }),
    ),
  );
  expect(active?.aborted).toBe(true);
  expect(writer.dropped()).toBe(2);
});
