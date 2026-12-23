import { Array as Arr, Deferred, Effect, Iterable, Stream } from "effect";
import type { Schema } from "effect";
import { asInputError, invalid } from "../input.js";
import type { Resources } from "../resources.js";
import { parseJson } from "../json.js";

interface Segment {
  readonly data: Uint8Array;
  readonly offset: number;
  used: number;
  // Absolute offsets and encoded sizes of indivisible JSON records.
  records?: Array<{ offset: number; size: number }>;
}

interface Page extends Segment {
  evict(): void;
}

function pageReader(pages: ReadonlyArray<Segment>, info: () => { start: number; bytes: number }) {
  return function readPage(
    offset: number,
    length: number,
    deferReference = false,
  ): {
    data: Uint8Array;
    next: number;
    reference?: Schema.JsonObject;
  } {
    const { start, bytes } = info();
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
  };
}

// A completed reply needs no spare page capacity or per-stream waiters.
// Its segments have the same offsets and atomic records as live output.
export function fixedOutput(blocks: Iterable<string | Schema.JsonObject>) {
  const pages: Array<Segment> = [];
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const block of blocks) {
    const text = typeof block === "string";
    const data = encoder.encode(text ? block : JSON.stringify(block));
    if (!data.length) {
      continue;
    }
    const page: Segment = { data, used: data.length, offset: bytes };
    if (!text) {
      page.records = [{ offset: bytes, size: data.length }];
    }
    pages.push(page);
    bytes += data.length;
  }
  const info = () => ({ bytes, start: 0, eof: true });
  return { info, readPage: pageReader(pages, info), waitFor: () => Effect.void };
}

// Charge allocated pages, including partially filled ones, to a single supervisor.
// A reader never pins a page. An overrun is an error, never a successful short read.
export function makeHistory(capacity = 64 * 1024 * 1024, shared?: Resources["history"]) {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new RangeError("Invalid history capacity");
  }
  const oldest = new Set<() => void>();
  let allocated = 0;

  // Reserve fixed data as a single unit. Eviction removes the entire allocation
  // so a reference can never resolve to the remaining suffix of an attachment.
  function reserve(size: number, remove: () => void) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > capacity) {
      throw invalid("Allocation exceeds history capacity");
    }
    while (allocated + size > capacity) {
      Iterable.headUnsafe(oldest)();
    }
    function evict() {
      if (oldest.delete(evict)) {
        release?.();
        allocated -= size;
        remove();
      }
    }
    const release = shared?.retain(size, evict);
    oldest.add(evict);
    allocated += size;
    return evict;
  }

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
      const page: Page = {
        data: new Uint8Array(size),
        offset: bytes,
        used: 0,
        evict: reserve(size, () => {
          pages.shift();
        }),
      };
      pages.push(page);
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

    const readPage = pageReader(pages, info);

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

  // Bound record count even for empty replies and publications.
  function reserveRecord(size: number, remove: () => void) {
    return reserve(Math.max(Math.min(capacity, 1024), size), remove);
  }
  return Object.assign(open, { reserveRecord, allocatedBytes: () => allocated });
}

export type History = ReturnType<ReturnType<typeof makeHistory>>;

// Keep the allocation private. A reader can mutate its own copy independently.
export function fixedBytes(input: Uint8Array) {
  const data = new Uint8Array(input);
  return (offset: number, limit: number) => {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > data.length ||
      !Number.isSafeInteger(limit) ||
      limit < 0
    ) {
      throw invalid("Invalid byte range");
    }
    const next = Math.min(offset + limit, data.length);
    return { data: data.slice(offset, next), next, eof: next === data.length };
  };
}
