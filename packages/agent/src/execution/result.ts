import { Cause, Data, Exit, Option, Schema } from "effect";
import { ImageSource } from "./source.js";
import { parseJson } from "../json.js";

const InlineImage = Schema.Struct({
  type: Schema.Literal("inline"),
  offset: Schema.Natural,
  length: Schema.Natural,
});
const Tags = Schema.Record(Schema.String, Schema.String);
const Images = Schema.Array(Schema.Union([InlineImage, ImageSource]));
const decodeTags = Schema.decodeUnknownSync(Schema.fromJsonString(Tags));
const decodeImages = Schema.decodeUnknownSync(Schema.fromJsonString(Images));
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      value: Schema.Json,
      tags: Tags,
      images: Images,
    }),
  ),
);

export function structured(metadata: string, data: Uint8Array) {
  const { value, tags, images } = decode(metadata);
  for (const image of images) {
    if (image.type === "inline" && image.offset + image.length > data.byteLength) {
      throw new InvalidResult();
    }
  }
  return { type: "structured" as const, value, tags, images, data };
}

export type Payload =
  | ReturnType<typeof structured>
  | { readonly type: "execution"; readonly value: number }
  | { readonly type: "json"; readonly value: Schema.Json }
  | { readonly type: "bytes"; readonly value: Uint8Array };

export const json = (value: Schema.Json): Payload => ({ type: "json", value });
export const bytes = (value: Uint8Array): Payload => ({ type: "bytes", value });

export type ExecutionResult =
  | { readonly status: "succeeded"; readonly value: Payload }
  | { readonly status: "failed"; readonly error: Payload }
  | { readonly status: "cancelled" };

export class ResultTooLarge extends Data.TaggedError("ResultTooLarge")<{ limit: number }> {
  override get message() {
    return `Result exceeds the storage limit of ${this.limit} bytes`;
  }
}
export class InvalidResult extends Data.TaggedError("InvalidResult") {}

// Observation can take a bounded prefix or one image without materializing
// a multi-megabyte value. Only read() reconstructs the whole publication.
export type ResultView =
  | { type: "execution"; value: number }
  | { type: "bytes"; byteLength: number }
  | { type: "json"; byteLength: number; prefix: (maxBytes: number) => string };

export interface StoredResult {
  readonly view?: ResultView;
  readonly images?: {
    count: number;
    sources: () => typeof Images.Type;
    read: (offset: number, length: number) => Uint8Array;
  };
  readonly status: ExecutionResult["status"];
  readonly size: number;
  readonly read: () => ExecutionResult;
  readonly binary?: {
    readonly size: number;
    readonly read: (offset: number, limit: number) => Uint8Array;
  };
}

type Failure = Error | Payload;

function failure(cause: Cause.Cause<Failure>): Payload {
  const error = Cause.findErrorOption(cause);
  if (Option.isNone(error) || Cause.hasDies(cause)) {
    return json({ name: "Defect", message: Cause.pretty(cause) });
  }
  const value = error.value;
  return value instanceof Error ? json({ name: value.name, message: value.message }) : value;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function binary(data: Uint8Array) {
  return {
    size: data.byteLength,
    read: (offset: number, length: number) => data.slice(offset, offset + length),
  };
}

function record(
  status: "succeeded" | "failed",
  size: number,
  view: ResultView,
  payload: () => Payload,
): StoredResult {
  return {
    status,
    size,
    view,
    read: () =>
      status === "succeeded" ? { status, value: payload() } : { status, error: payload() },
  };
}

function storeJson(
  status: "succeeded" | "failed",
  body: Uint8Array,
  extra?: {
    data: Uint8Array;
    tags: string;
    images: string;
    count: number;
    size: number;
    raw: boolean;
  },
): StoredResult {
  const view: ResultView = {
    type: "json",
    byteLength: body.length,
    prefix: (limit) =>
      new TextDecoder().decode(body.subarray(0, Math.max(0, limit)), { stream: true }),
  };
  const value = () => parseJson(decoder.decode(body));
  if (!extra) {
    return record(status, body.length, view, () => json(value()));
  }
  const sources = () => decodeImages(extra.images);
  const bytes = binary(extra.data);
  return {
    ...record(status, extra.size, view, () => ({
      type: "structured",
      value: value(),
      tags: decodeTags(extra.tags),
      images: sources(),
      data: extra.data.slice(),
    })),
    ...(extra.raw && { binary: bytes }),
    ...(extra.count && { images: { count: extra.count, sources, read: bytes.read } }),
  };
}

function encode(value: Schema.Json) {
  return encoder.encode(
    JSON.stringify(value, (_, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) {
        throw new InvalidResult();
      }
      if (item === undefined || typeof item === "symbol" || typeof item === "function") {
        throw new InvalidResult();
      }
      return item;
    }),
  );
}

export function storeResult(
  exit: Exit.Exit<Payload, Failure>,
  limit: number,
): StoredResult | ResultTooLarge | InvalidResult {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
    return { status: "cancelled", size: 0, read: () => ({ status: "cancelled" }) };
  }
  try {
    const payload = Exit.isSuccess(exit) ? exit.value : failure(exit.cause);
    const status = Exit.isSuccess(exit) ? "succeeded" : "failed";
    if (payload.type === "execution") {
      const { value } = payload;
      if (!Number.isSafeInteger(value) || value < 1) {
        return new InvalidResult();
      }
      const size = String(value).length;
      if (size > limit) {
        return new ResultTooLarge({ limit });
      }
      return record(status, size, { type: "execution", value }, () => ({
        type: "execution",
        value,
      }));
    }
    if (payload.type === "bytes") {
      const byteLength = payload.value.byteLength;
      if (byteLength > limit) {
        return new ResultTooLarge({ limit });
      }
      const data = new Uint8Array(payload.value);
      return {
        ...record(status, byteLength, { type: "bytes", byteLength }, () => bytes(data.slice())),
        binary: binary(data),
      };
    }
    const body = encode(payload.value);
    if (body.length > limit) {
      return new ResultTooLarge({ limit });
    }
    if (payload.type === "json") {
      return storeJson(status, body);
    }
    const tags = JSON.stringify(payload.tags);
    const images = JSON.stringify(payload.images);
    // Count the exact JSON envelope plus the unencoded binary data.
    const size =
      body.length +
      Buffer.byteLength(tags) +
      Buffer.byteLength(images) +
      '{"value":,"tags":,"images":}'.length +
      payload.data.byteLength;
    if (size > limit) {
      return new ResultTooLarge({ limit });
    }
    return storeJson(status, body, {
      data: new Uint8Array(payload.data),
      tags,
      images,
      count: payload.images.length,
      size,
      raw: payload.tags["0"] === "binary",
    });
  } catch {
    return new InvalidResult();
  }
}
