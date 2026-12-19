import { Array as Arr, Deferred, Effect, Iterable, PlatformError, Stream } from "effect";
import type { Schema } from "effect";
import { parseJson } from "../json.js";

interface Page {
  readonly data: Uint8Array;
  readonly offset: number;
  used: number;
  // Absolute offsets and encoded sizes of indivisible JSON records.
  records?: Array<{ offset: number; size: number }>;
  evict(): void;
}

export function invalid(description: string) {
  return PlatformError.badArgument({ module: "Waykr", method: "input", description });
}

export function asInputError(error: unknown) {
  return PlatformError.isPlatformError(error) ? error : invalid(String(error));
}

// Charge allocated pages, including partially filled ones, to a single supervisor.
// A reader never pins a page. An overrun is an error, never a successful short read.
export function makeHistory(capacity = 64 * 1024 * 1024) {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new RangeError("Invalid history capacity");
  }
  const oldest = new Set<Page>();
  let allocated = 0;

  function open(limit = 8 * 1024 * 1024) {
    const pages: Array<Page> = [];
    const size = Math.min(16_384, capacity, limit);
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError("Invalid history size");
    }
    let bytes = 0;
    let eof = false;
    let changed = Deferred.makeUnsafe<void>();

    function allocate() {
      if ((pages.length + 1) * size > limit) {
        Arr.getUnsafe(pages, 0).evict();
      }
      while (allocated + size > capacity) {
        Iterable.headUnsafe(oldest).evict();
      }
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
      if (eof) {
        throw new Error("Output already closed");
      }
      for (let i = 0; i < chunk.length;) {
        const last = pages.at(-1);
        const page = last && last.used < size ? last : allocate();
        const n = Math.min(size - page.used, chunk.length - i);
        page.data.set(chunk.subarray(i, i + n), page.used);
        page.used += n;
        bytes += n;
        i += n;
      }
      const previous = changed;
      changed = Deferred.makeUnsafe();
      Deferred.doneUnsafe(previous, Effect.void);
    }

    // A record fits in one page so eviction can never leave a partial reference.
    function appendRecord(record: Schema.JsonObject) {
      if (eof) {
        throw new Error("Output already closed");
      }
      const data = new TextEncoder().encode(JSON.stringify(record));
      if (data.length > size) {
        throw invalid("Output reference exceeds history page size");
      }
      const last = pages.at(-1);
      const page = last && last.used + data.length <= size ? last : allocate();
      (page.records ??= []).push({ offset: bytes, size: data.length });
      append(data);
    }

    function end() {
      eof = true;
      Deferred.doneUnsafe(changed, Effect.void);
    }

    const info = () => ({ bytes, start: pages[0]?.offset ?? bytes, eof });

    function readPage(
      offset: number,
      length: number,
      deferReference = false,
    ): {
      data: Uint8Array;
      next: number;
      reference?: Schema.JsonObject;
    } {
      const { start } = info();
      if (offset < start) {
        throw invalid(`Output expired at byte ${offset}. First available byte is ${start}`);
      }
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset > bytes ||
        length < 0
      ) {
        throw invalid("Invalid output range");
      }

      // Short pages can occur before a record. Find the first page containing offset.
      let lo = 0,
        hi = pages.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const page = Arr.getUnsafe(pages, mid);
        if (page.offset + page.used <= offset) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const end = Math.min(bytes, offset + length);
      let next = offset;
      const chunks: Array<Uint8Array> = [];
      for (let i = lo; next < end; i++) {
        const page = Arr.getUnsafe(pages, i);
        const record = page.records?.find((r) => r.offset + r.size > next);
        if (record && record.offset < next) {
          throw invalid("Offset inside an output reference");
        }
        if (record?.offset === offset) {
          if (length < record.size) {
            if (deferReference) {
              return { data: new Uint8Array(), next: offset };
            }
            throw invalid(`Increase maxBytes to at least ${record.size} for this reference`);
          }
          const from = offset - page.offset;
          const encoded = page.data.subarray(from, from + record.size);
          const reference = parseJson(new TextDecoder().decode(encoded));
          if (!reference || typeof reference !== "object" || Array.isArray(reference)) {
            throw invalid("Invalid output reference");
          }
          return {
            data: new Uint8Array(),
            next: offset + record.size,
            reference,
          };
        }
        const until = Math.min(end, record?.offset ?? page.offset + page.used);
        chunks.push(page.data.subarray(next - page.offset, until - page.offset));
        next = until;
        if (record) {
          break;
        }
      }
      const data = new Uint8Array(next - offset);
      let cursor = 0;
      for (const chunk of chunks) {
        data.set(chunk, cursor);
        cursor += chunk.length;
      }
      return { data, next };
    }

    function read(offset: number, length: number) {
      const page = readPage(offset, length);
      if (page.reference) {
        throw invalid("Cannot read an output reference as bytes");
      }
      return page.data;
    }

    const waitFor = Effect.fnUntraced(function* (offset: number) {
      while (offset === bytes && !eof) {
        yield* Deferred.await(changed);
      }
    });

    const stream = (until?: number) =>
      Stream.unfold(0, (offset) =>
        Effect.gen(function* () {
          if (until !== undefined && (!Number.isSafeInteger(until) || until < 0 || until > bytes)) {
            return yield* invalid("Invalid snapshot");
          }
          if (offset !== until) {
            yield* waitFor(offset);
          }
          const length = Math.min(65_536, (until ?? bytes) - offset);
          if (!length) {
            return undefined;
          }
          const data = yield* Effect.try({
            try: () => read(offset, length),
            catch: asInputError,
          });
          return [data, offset + data.length] as const;
        }),
      );

    function dispose() {
      end();
      while (pages.length) {
        Arr.getUnsafe(pages, 0).evict();
      }
    }

    return { append, appendRecord, end, info, readPage, read, waitFor, stream, dispose };
  }

  return Object.assign(open, { allocatedBytes: () => allocated });
}

export type History = ReturnType<ReturnType<typeof makeHistory>>;
