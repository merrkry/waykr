import { Predicate } from "effect";

/** A diagnostic safe to show without printing request, token or storage details. */
export class AuthError extends Error {
  readonly _tag = "AuthError";
}

export function authMessage(error: unknown) {
  return Predicate.isTagged(error, "AuthError") && Predicate.isError(error)
    ? error.message
    : "Could not access ChatGPT credentials";
}
