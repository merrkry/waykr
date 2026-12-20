/*!
 * Adapted from @earendil-works/pi-codemode 1.10.0, ranking.ts and declarations.ts
 * https://github.com/earendil-works/pi/tree/main/packages/codemode/src
 *
 * MIT License
 *
 * Copyright (c) 2026 Earendil Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { JsonPointer, Predicate } from "effect";
import type { Tool } from "effect/ai/McpSchema";

export interface SearchSource {
  server: string;
  tools: Iterable<Tool>;
  description?: string;
}

interface Hit {
  server: string;
  tool: Tool;
}

// Exact names come first, then the number of distinct query terms covered,
// then BM25 (k1 = 1.2, b = 0.75). Ties keep catalog order. Only description
// and parameter text are length-normalized.
export function rankTools(
  query: string,
  sources: ReadonlyArray<SearchSource>,
  limit: number,
  scope: "server" | "global",
): Array<Hit> {
  const queryTerms = new Set(tokenize(query));
  if (!queryTerms.size || limit <= 0) {
    return [];
  }
  const indexed = indexTools(sources, scope === "server");
  if (!indexed.length) {
    return [];
  }
  const averageLength =
    indexed.reduce((sum, document) => sum + document.textLength, 0) / indexed.length || 1;
  const idf = new Map(
    [...queryTerms].map((term) => {
      const frequency = indexed.filter(
        (document) =>
          document.nameTerms.has(term) ||
          document.textCounts.has(term) ||
          document.namespaceTerms.has(term),
      ).length;
      return [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))] as const;
    }),
  );
  // Matching every term of a local name earns one extra match per query term.
  const fullNameBonus = [...idf.values()].reduce((sum, value) => sum + value, 0);
  const exactQuery = normalizeName(query);
  const matches: Array<{ hit: Hit; score: number; covered: number; exact: boolean }> = [];
  for (const document of indexed) {
    const norm = K1 * (1 - B + (B * document.textLength) / averageLength);
    let score = 0;
    let covered = 0;
    for (const [term, rarity] of idf) {
      const count = document.textCounts.get(term) ?? 0;
      const weight =
        (document.nameTerms.has(term) ? NAME_WEIGHT : 0) +
        (document.namespaceTerms.has(term) ? NAMESPACE_WEIGHT : 0) +
        (count * (K1 + 1)) / (count + norm);
      if (weight > 0) {
        covered++;
      }
      score += rarity * weight;
    }
    if (score === 0) {
      continue;
    }
    const local = document.localNameTerms;
    if (local.length > 0 && local.every((term) => queryTerms.has(term))) {
      score += fullNameBonus;
    }
    matches.push({
      hit: document.hit,
      score,
      covered,
      exact: isExactNameQuery(exactQuery, document.name),
    });
  }
  return matches
    .sort(
      (left, right) =>
        Number(right.exact) - Number(left.exact) ||
        right.covered - left.covered ||
        right.score - left.score,
    )
    .slice(0, limit)
    .map((match) => match.hit);
}

function indexTools(sources: ReadonlyArray<SearchSource>, scoped: boolean) {
  const indexed = [];
  for (const { server, tools, description } of sources) {
    // In a global search the alias participates in both name matching and
    // server relevance. Within a server it would match every tool.
    const prefix = scoped ? "" : JSON.stringify(server) + "__";
    const namespaceTerms = new Set(scoped ? [] : tokenize(server + " " + (description ?? "")));
    for (const tool of tools) {
      const name = prefix + tool.name;
      const text = tokenize(toolSearchText(tool));
      const textCounts = new Map<string, number>();
      for (const term of text) {
        textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
      }
      indexed.push({
        hit: { server, tool },
        name,
        nameTerms: new Set(tokenize(name)),
        localNameTerms: tokenize(tool.name.split("__").at(-1) ?? ""),
        namespaceTerms,
        textCounts,
        textLength: text.length,
      });
    }
  }
  return indexed;
}

const K1 = 1.2;
const B = 0.75;

/**
 * A query term in the name counts this many times its IDF. The text part of a term is at most `K1 + 1` (2.2) times
 * its IDF and about 1 for a single mention, so a name match beats any number of mentions in the text.
 */
const NAME_WEIGHT = 3;

/**
 * A query term in the namespace text counts this many times its IDF. Every tool of the namespace shares it, so it helps
 * find the namespace but not the tool in it.
 */
const NAMESPACE_WEIGHT = 0.5;

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

const STOP_WORDS = new Set(
  "a an and are as at be by for from in is it of on or that the this to with".split(" "),
);

/** Unicode word segmentation with identifier boundaries and English stop words/singular forms. */
function tokenize(text: string): Array<string> {
  const normalized = text
    .normalize("NFC")
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  // Plain ASCII can split on spaces. Other scripts may have no word separators.
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(" ")
    : Array.from(wordSegmenter.segment(normalized), (segment) =>
        segment.isWordLike ? segment.segment : "",
      );
  return words
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
    .map((word) => (/^[a-z0-9]+$/.test(word) ? stem(word) : word));
}

/** Naive singular form, so `issues` matches `issue` and `searches` matches `search`. */
function stem(term: string): string {
  if (term.length > 4 && term.endsWith("ies")) {
    return `${term.slice(0, -3)}y`;
  }
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) {
    return term.slice(0, -2);
  }
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) {
    return term.slice(0, -1);
  }
  return term;
}

/** Lowercase with characters invalid in script identifiers as `_`, so `dev-radius` matches `dev_radius`. */
function normalizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_$]/g, "_");
}

/**
 * Whether the whole query is the tool's name: its full name or a suffix after a `__` separator, so `thread_read` and
 * `app__thread_read` both name `mcp__app__thread_read`.
 */
function isExactNameQuery(query: string, name: string): boolean {
  const normalized = normalizeName(name);
  return normalized === query || normalized.endsWith(`__${query}`);
}

/**
 * Search text of a tool: its description and its parameters' names and descriptions, following local `$ref`s. The
 * ranker reads the name from the document's `name`.
 */
function toolSearchText(tool: Tool): string {
  const parts = [tool.description ?? tool.title ?? ""];
  schemaText(tool.inputSchema, tool.inputSchema, parts, new Set([tool.inputSchema]));
  return parts.join(" ");
}

/**
 * Schema descriptions and property names, recursively, following local `$ref`s into `root`. `seen` holds the
 * subschemas already reached through a reference, so recursive and shared definitions are read once, and
 * definitions no property references are not read.
 */
function schemaText(
  schema: unknown,
  root: Tool["inputSchema"],
  parts: Array<string>,
  seen: Set<object>,
): void {
  if (!Predicate.isObject(schema)) {
    return;
  }
  if (typeof schema.$ref === "string") {
    const target = resolveSchemaRef(schema.$ref, root);
    if (target && !seen.has(target)) {
      seen.add(target);
      schemaText(target, root, parts, seen);
    }
  }
  if (typeof schema.description === "string") {
    parts.push(schema.description);
  }
  if (Predicate.isObject(schema.properties)) {
    for (const [name, property] of Object.entries(schema.properties)) {
      parts.push(name);
      schemaText(property, root, parts, seen);
    }
  }
  schemaText(schema.items, root, parts, seen);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      for (const variant of variants) {
        schemaText(variant, root, parts, seen);
      }
    }
  }
}

function resolveSchemaRef(ref: string, root: Tool["inputSchema"]): object | undefined {
  if (ref !== "#" && !ref.startsWith("#/")) {
    return undefined;
  }
  let current: unknown = root;
  for (const segment of ref.slice(2).split("/").filter(Boolean)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Schemas come from tools and MCP servers: a malformed escape names nothing instead of failing the caller.
      return undefined;
    }
    const key = JsonPointer.unescapeToken(decoded);
    if (!Predicate.isObject(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return Predicate.isObject(current) ? current : undefined;
}
