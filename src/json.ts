import type { Schema } from "effect";

// Without a reviver, JSON.parse can only produce JSON values.
export const parseJson: (text: string) => Schema.MutableJson = JSON.parse;
