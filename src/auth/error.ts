/** A diagnostic safe to show without printing request, token or storage details. */
export class AuthError extends Error {
  readonly _tag = "AuthError";
}
