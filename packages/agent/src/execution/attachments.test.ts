import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { AttachmentExpired } from "./attachments.js";
import type { ExecutionTrace } from "./diagnostics.js";
import { json } from "./result.js";
import { ExecutionExpired, makeSupervisor } from "./supervisor.js";

it.effect("shares a small budget between live output, reply bytes and the content view", () =>
  Effect.gen(function* () {
    const supervisor = yield* makeSupervisor({ historyBytes: 64 });
    const id = yield* supervisor.start("owner", () => ({
      execution: { kind: "mcp" },
      run: Effect.never,
    }));
    const payload = new Uint8Array(60);
    yield* supervisor.retain(id, payload, [{ type: "text", text: "文!" }]);
    expect((yield* supervisor.usage()).historyBytes).toBe(64);
    yield* Effect.flip(supervisor.retain(id, payload, [{ type: "text", text: "文!!" }]));
    expect((yield* supervisor.content(id, 0)).parts).toEqual([{ type: "text", text: "文!" }]);
    yield* supervisor.start("live", (open) => {
      const output = open();
      output.append(Uint8Array.of(7));
      return { execution: { kind: "script", output }, run: Effect.never };
    });
    expect(yield* Effect.flip(supervisor.content(id, 0))).toBeInstanceOf(AttachmentExpired);
    expect((yield* supervisor.usage()).historyBytes).toBe(64);
  }),
);

it.effect("retains a reply with its parts until history pressure or owner release", () =>
  Effect.gen(function* () {
    const events: Array<ExecutionTrace> = [];
    const supervisor = yield* makeSupervisor({ historyBytes: 1024 }, undefined, 0, undefined, (e) =>
      events.push(e),
    );
    const id = yield* supervisor.start("owner", () => ({
      execution: { kind: "mcp" },
      run: Effect.never,
    }));
    const data = Uint8Array.of(1, 2, 3);
    const payload = Uint8Array.of(65, 66);
    yield* supervisor.retain(id, payload, [
      { type: "reference", reference: { type: "image" }, data },
    ]);
    const source = { type: "attachment" as const, id, part: 0 };
    const reply = { type: "reply" as const, id };
    data.fill(0);
    payload.fill(0);
    yield* supervisor.readRetained(reply, 0, 0, 2);
    const first = yield* supervisor.readRetained(source, 0, 2, 2);
    expect(first).toEqual({ data: Uint8Array.of(1, 2), next: 2, eof: false });
    first.data.fill(0);
    expect((yield* supervisor.readRetained(source, 0, 3)).data).toEqual(Uint8Array.of(1, 2, 3));
    expect((yield* supervisor.readRetained(reply, 0, 3, 2)).data).toEqual(Uint8Array.of(65, 66));
    const used = (yield* supervisor.usage()).historyBytes;
    expect(used).toBeGreaterThanOrEqual(5);

    // Reject an oversized allocation before discarding any retained data.
    const replacement = yield* supervisor.start("second", () => ({
      execution: { kind: "mcp" },
      run: Effect.never,
    }));
    yield* Effect.flip(supervisor.retain(replacement, new Uint8Array(1025), []));
    expect((yield* supervisor.usage()).historyBytes).toBe(used);
    expect((yield* supervisor.readRetained(source, 2, 2)).data).toEqual(Uint8Array.of(3));
    yield* supervisor.retain(replacement, Uint8Array.of(67), [{ type: "text", text: "new" }]);

    for (const ref of [source, reply]) {
      expect(yield* Effect.flip(supervisor.readRetained(ref, 0, 3, 2))).toEqual(
        new AttachmentExpired({ id }),
      );
    }
    expect(events).toEqual([
      { type: "read", id, caller: 2, source: "attachment", bytes: 2 },
      { type: "read", id, caller: 2, source: "reply", bytes: 2 },
    ]);
    expect(yield* Effect.flip(supervisor.content(id, 0))).toBeInstanceOf(AttachmentExpired);
    yield* supervisor.cancel(id);
    yield* supervisor.result(id);
    expect((yield* supervisor.content(replacement, 0)).parts).toEqual([
      { type: "text", text: "new" },
    ]);
    yield* supervisor.release(id);
    yield* supervisor.cancel(replacement);
    yield* supervisor.result(replacement);
    yield* supervisor.release(replacement);
    expect(yield* Effect.flip(supervisor.content(replacement, 0))).toBeInstanceOf(ExecutionExpired);
    expect((yield* supervisor.usage()).historyBytes).toBe(0);
  }),
);

it.effect("frees all retained replies on record eviction and shutdown", () =>
  Effect.gen(function* () {
    const supervisor = yield* makeSupervisor({ maxRecords: 1 });
    const start = Effect.fnUntraced(function* () {
      const id = yield* supervisor.start("owner", () => ({
        execution: { kind: "mcp" },
        run: Effect.never,
      }));
      yield* supervisor.retain(id, Uint8Array.of(42), []);

      yield* supervisor.cancel(id);
      yield* supervisor.result(id);
      return { id };
    });
    const first = yield* start();
    const used = (yield* supervisor.usage()).historyBytes;
    expect(used).toBeGreaterThan(0);
    const second = yield* start();
    expect((yield* supervisor.usage()).historyBytes).toBe(used);
    expect(yield* Effect.flip(supervisor.content(first.id, 0))).toBeInstanceOf(ExecutionExpired);
    const owner = yield* supervisor.start("next", () => ({
      execution: { kind: "script" },
      run: Effect.succeed(json(null)),
    }));
    yield* supervisor.result(owner);
    expect((yield* supervisor.usage()).historyBytes).toBe(0);
    expect(yield* Effect.flip(supervisor.content(second.id, 0))).toBeInstanceOf(ExecutionExpired);
    yield* start();
    yield* supervisor.shutdown;
    expect((yield* supervisor.usage()).historyBytes).toBe(0);
  }),
);
