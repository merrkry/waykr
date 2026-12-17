import { Cause, Data, Exit, Option } from "effect";
import type { Schema } from "effect";
import { parseJson } from "../json.js";

export type Payload =
  | { readonly type: "execution"; readonly value: number }
  | { readonly type: "json"; readonly value: Schema.Json }
  | { readonly type: "bytes"; readonly value: Uint8Array };

export const json = (value: Schema.Json): Payload => ({ type: "json", value });
export const bytes = (value: Uint8Array): Payload => ({ type: "bytes", value });

export type ExecutionResult =
  | { readonly status: "succeeded"; readonly value: Payload }
  | { readonly status: "failed"; readonly error: Payload }
  | { readonly status: "cancelled" };

export class ResultTooLarge extends Data.TaggedError("ResultTooLarge")<{ limit: number }> {}
export class InvalidResult extends Data.TaggedError("InvalidResult") {}

export interface StoredResult {
  readonly status: ExecutionResult["status"];
  readonly size: number;
  readonly read: () => ExecutionResult;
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

function restore(type: Payload["type"], data: Uint8Array): Payload {
  if (type === "bytes") {
    return bytes(data.slice());
  }
  const value = parseJson(decoder.decode(data));
  if (type === "json") {
    return json(value);
  }
  if (typeof value !== "number") {
    throw new InvalidResult();
  }
  return { type, value };
}

// Keep a private copy. Neither the producer nor a reader owns the retained bytes.
function store(
  status: "succeeded" | "failed",
  type: Payload["type"],
  data: Uint8Array,
): StoredResult {
  return {
    status,
    size: data.byteLength,
    read() {
      const payload = restore(type, data);
      return status === "succeeded" ? { status, value: payload } : { status, error: payload };
    },
  };
}

export function storeResult(exit: Exit.Exit<Payload, Failure>, limit: number) {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
    return {
      status: "cancelled",
      size: 0,
      read: () => ({ status: "cancelled" }),
    } satisfies StoredResult;
  }
  try {
    const payload = Exit.isSuccess(exit) ? exit.value : failure(exit.cause);
    const status = Exit.isSuccess(exit) ? "succeeded" : "failed";
    if (
      payload.type === "execution" &&
      (!Number.isSafeInteger(payload.value) || payload.value < 1)
    ) {
      return new InvalidResult();
    }
    if (payload.type === "bytes") {
      if (payload.value.byteLength > limit) {
        return new ResultTooLarge({ limit });
      }
      return store(status, payload.type, new Uint8Array(payload.value));
    }
    const text = JSON.stringify(payload.value, (_, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new InvalidResult();
      }
      if (value === undefined || typeof value === "symbol" || typeof value === "function") {
        throw new InvalidResult();
      }
      return value;
    });
    if (text.length > limit) {
      return new ResultTooLarge({ limit });
    }
    const data = encoder.encode(text);
    if (data.length > limit) {
      return new ResultTooLarge({ limit });
    }
    return store(status, payload.type, data);
  } catch {
    return new InvalidResult();
  }
}
