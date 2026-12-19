import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { AttachmentExpired } from "./attachments.js";
import { json } from "./result.js";
import { ExecutionExpired, makeSupervisor } from "./supervisor.js";

it.effect("shares a small budget between live output, reply bytes and the content view", () =>
  Effect.gen(function* () {
    const supervisor = yield* makeSupervisor({ historyBytes: 64 });
    const id = yield* supervisor.start("owner", (open) => ({
      execution: { kind: "script", output: open() },
      run: Effect.never,
    }));
    const payload = new Uint8Array(60);
    const attachment = yield* supervisor.retain(id, payload, [{ type: "text", text: "文!" }]);
    expect((yield* supervisor.usage()).historyBytes).toBe(64);
    yield* Effect.flip(supervisor.retain(id, payload, [{ type: "text", text: "文!!" }]));
    expect((yield* supervisor.content(id, 0, {}, attachment)).parts).toEqual([
      { type: "text", text: "文!" },
    ]);
    yield* supervisor.start("live", (open) => {
      const output = open();
      output.append(Uint8Array.of(7));
      return { execution: { kind: "script", output }, run: Effect.never };
    });
    expect(yield* Effect.flip(supervisor.content(id, 0, {}, attachment))).toBeInstanceOf(
      AttachmentExpired,
    );
    expect((yield* supervisor.usage()).historyBytes).toBe(64);
  }),
);

it.effect("retains a reply with its parts until history pressure or owner release", () =>
  Effect.gen(function* () {
    const supervisor = yield* makeSupervisor({ historyBytes: 1024 });
    const id = yield* supervisor.start("owner", () => ({
      execution: { kind: "script" },
      run: Effect.never,
    }));
    const data = Uint8Array.of(1, 2, 3);
    const payload = Uint8Array.of(65, 66);
    const attachment = yield* supervisor.retain(id, payload, [
      { type: "reference", reference: { type: "image" }, data },
    ]);
    const source = { type: "attachment" as const, id, attachment, part: 0 };
    const reply = { type: "reply" as const, id, attachment };
    data.fill(0);
    payload.fill(0);
    const first = yield* supervisor.readAttachment(source, 0, 2);
    expect(first).toEqual({ data: Uint8Array.of(1, 2), next: 2, eof: false });
    first.data.fill(0);
    expect((yield* supervisor.readAttachment(source, 0, 3)).data).toEqual(Uint8Array.of(1, 2, 3));
    expect((yield* supervisor.readAttachment(reply, 0, 3)).data).toEqual(Uint8Array.of(65, 66));
    const used = (yield* supervisor.usage()).historyBytes;
    expect(used).toBeGreaterThanOrEqual(5);

    // Reject an oversized allocation before discarding any retained data.
    yield* Effect.flip(supervisor.retain(id, new Uint8Array(1025), []));
    expect((yield* supervisor.usage()).historyBytes).toBe(used);
    expect((yield* supervisor.readAttachment(source, 2, 2)).data).toEqual(Uint8Array.of(3));

    const replacement = yield* supervisor.retain(id, Uint8Array.of(67), [
      { type: "text", text: "new" },
    ]);
    expect(replacement).not.toBe(attachment);
    for (const ref of [source, reply]) {
      expect(yield* Effect.flip(supervisor.readAttachment(ref, 0, 3))).toEqual(
        new AttachmentExpired({ id, attachment }),
      );
    }
    expect(yield* Effect.flip(supervisor.content(id, 0, {}, attachment))).toBeInstanceOf(
      AttachmentExpired,
    );
    yield* supervisor.cancel(id);
    yield* supervisor.result(id);
    expect((yield* supervisor.content(id, 0, {}, replacement)).parts).toEqual([
      { type: "text", text: "new" },
    ]);
    yield* supervisor.release(id);
    expect(yield* Effect.flip(supervisor.content(id, 0, {}, replacement))).toBeInstanceOf(
      ExecutionExpired,
    );
    expect((yield* supervisor.usage()).historyBytes).toBe(0);
  }),
);

it.effect("frees all retained replies on record eviction and shutdown", () =>
  Effect.gen(function* () {
    const supervisor = yield* makeSupervisor({ maxRecords: 1 });
    const start = Effect.fnUntraced(function* () {
      const id = yield* supervisor.start("owner", () => ({
        execution: { kind: "script" },
        run: Effect.never,
      }));
      const attachment = yield* supervisor.retain(id, Uint8Array.of(42), []);
      yield* supervisor.retain(id, Uint8Array.of(43), []);
      yield* supervisor.cancel(id);
      yield* supervisor.result(id);
      return { id, attachment };
    });
    const first = yield* start();
    const used = (yield* supervisor.usage()).historyBytes;
    expect(used).toBeGreaterThan(0);
    const second = yield* start();
    expect((yield* supervisor.usage()).historyBytes).toBe(used);
    expect(
      yield* Effect.flip(supervisor.content(first.id, 0, {}, first.attachment)),
    ).toBeInstanceOf(ExecutionExpired);
    const owner = yield* supervisor.start("next", () => ({
      execution: { kind: "script" },
      run: Effect.succeed(json(null)),
    }));
    yield* supervisor.result(owner);
    expect((yield* supervisor.usage()).historyBytes).toBe(0);
    expect(
      yield* Effect.flip(supervisor.content(second.id, 0, {}, second.attachment)),
    ).toBeInstanceOf(ExecutionExpired);
    yield* start();
    yield* supervisor.shutdown;
    expect((yield* supervisor.usage()).historyBytes).toBe(0);
  }),
);
