import { PlatformError } from "effect";

export function invalid(description: string) {
  return PlatformError.badArgument({ module: "Waykr", method: "input", description });
}

export function asInputError(error: unknown) {
  return PlatformError.isPlatformError(error) ? error : invalid(String(error));
}
