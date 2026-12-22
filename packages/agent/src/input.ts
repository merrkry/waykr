import { PlatformError, Schema } from "effect";

export const Label = Schema.String.check(Schema.isMaxLength(256), Schema.isPattern(/\S/));

export function invalid(description: string) {
  return PlatformError.badArgument({ module: "Waykr", method: "input", description });
}

export function asInputError(error: unknown) {
  return PlatformError.isPlatformError(error) ? error : invalid(String(error));
}
