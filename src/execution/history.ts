import { Deferred, Effect, PlatformError, Stream } from "effect";

interface Page {
  readonly data: Uint8Array;
  readonly offset: number;
  used: number;
  evict(): void;
}

export function invalid(description: string) {
  return PlatformError.badArgument({ module: "Waykr", method: "input", description });
}

export function asInputError(error: unknown) {
  return PlatformError.isPlatformError(error) ? error : invalid(String(error));
}

// Charge allocated pages, including partially filled ones, to a single session.
// A reader never pins a page. An overrun is an error, never a successful short read.
export function makeHistory(sessionBytes = 64 * 1024 * 1024) {
  if (!Number.isSafeInteger(sessionBytes) || sessionBytes <= 0)
    throw new RangeError("Invalid session capacity");
  const oldest = new Set<Page>();
  let allocated = 0;

  function open(limit = 8 * 1024 * 1024) {
    const pages: Page[] = [];
    const size = Math.min(16384, sessionBytes, limit);
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Invalid history size");
    let bytes = 0;
    let eof = false;
    let changed = Deferred.makeUnsafe<void>();

    function allocate() {
      if ((pages.length + 1) * size > limit) pages[0]!.evict();
      while (allocated + size > sessionBytes) oldest.values().next().value!.evict();
      const page: Page = {
        data: new Uint8Array(size),
        offset: bytes,
        used: 0,
        evict() {
          pages.shift();
          oldest.delete(page);
          allocated -= size;
        },
      };
      pages.push(page);
      oldest.add(page);
      allocated += size;
      return page;
    }

    function append(chunk: Uint8Array) {
      if (eof) throw new Error("Output already closed");
      for (let i = 0; i < chunk.length;) {
        const last = pages.at(-1);
        const page = last && last.used < size ? last : allocate();
        const n = Math.min(size - page.used, chunk.length - i);
        page.data.set(chunk.subarray(i, i + n), page.used);
        page.used += n;
        bytes += n;
        i += n;
      }
      Deferred.doneUnsafe(changed, Effect.void);
      changed = Deferred.makeUnsafe();
    }

    function end() {
      eof = true;
      Deferred.doneUnsafe(changed, Effect.void);
    }

    const info = () => ({ bytes, start: pages[0]?.offset ?? bytes, eof });

    function read(offset: number, length: number) {
      const { start } = info();
      if (offset < start)
        throw invalid(`Output expired at byte ${offset}. First available byte is ${start}`);
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset > bytes ||
        length < 0
      )
        throw invalid("Invalid output range");
      const data = new Uint8Array(Math.min(length, bytes - offset));
      for (let i = 0; i < data.length;) {
        const page = pages[Math.floor((offset + i - start) / size)]!;
        const from = offset + i - page.offset;
        const n = Math.min(data.length - i, page.used - from);
        data.set(page.data.subarray(from, from + n), i);
        i += n;
      }
      return data;
    }

    const stream = (until?: number) =>
      Stream.unfold(0, (offset) =>
        Effect.gen(function* () {
          if (until !== undefined && (!Number.isSafeInteger(until) || until < 0 || until > bytes))
            return yield* invalid("Invalid snapshot");
          while (offset === bytes && !eof && offset !== until) yield* Deferred.await(changed);
          const length = Math.min(65536, (until ?? bytes) - offset);
          if (!length) return undefined;
          const data = yield* Effect.try({
            try: () => read(offset, length),
            catch: asInputError,
          });
          return [data, offset + data.length] as const;
        }),
      );

    function dispose() {
      end();
      while (pages.length) pages[0]!.evict();
    }

    return { append, end, info, read, stream, dispose };
  }

  return Object.assign(open, { allocatedBytes: () => allocated });
}

export type History = ReturnType<ReturnType<typeof makeHistory>>;
