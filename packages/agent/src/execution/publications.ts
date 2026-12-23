import { Data, Iterable } from "effect";
import { invalid } from "../input.js";
import { fixedBytes } from "./history.js";
import type { makeHistory } from "./history.js";
import type { PublicationRef } from "./source.js";

export class PublicationExpired extends Data.TaggedError("PublicationExpired")<{
  id: number;
  publication: number;
}> {
  override get message() {
    return `Publication ${this.publication} of execution ${this.id} expired`;
  }
}

export function makePublications(id: number, history: ReturnType<typeof makeHistory>) {
  const values = new Map<
    number,
    { ref: PublicationRef; read: ReturnType<typeof fixedBytes>; dispose: () => void }
  >();
  const labels = new Map<string, PublicationRef>();
  let next = 1;

  function publish(data: Uint8Array, format: "json" | "bytes", label?: string) {
    if (label !== undefined && labels.has(label)) {
      throw invalid(`Publication label ${JSON.stringify(label)} is already in use`);
    }
    const publication = next++;
    const ref: PublicationRef = {
      type: "publication",
      id,
      publication,
      format,
      byteLength: data.length,
      ...(label !== undefined && { label }),
    };
    const size = data.length + Buffer.byteLength(label ?? "");
    const dispose = history.reserveRecord(size, () => {
      values.delete(publication);
      if (label !== undefined) {
        labels.delete(label);
      }
    });
    values.set(publication, { ref, read: fixedBytes(data), dispose });
    if (label !== undefined) {
      labels.set(label, ref);
    }
    return ref;
  }

  return {
    publish,
    get: (publication: number) => values.get(publication),
    lookup: (label: string) => labels.get(label),
    size: () => values.size,
    list: (limit: number, after = 0) =>
      Array.from(
        Iterable.take(
          Iterable.filter(values.values(), ({ ref }) => ref.publication > after),
          limit,
        ),
        ({ ref }) => ref,
      ),
    dispose() {
      for (const value of values.values()) {
        value.dispose();
      }
    },
  };
}
