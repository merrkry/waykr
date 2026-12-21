import type { JSValueHandle, QuickJS } from "quickjs-wasi";
import { parseJson } from "../json.js";

const fields = [
  "protocol",
  "username",
  "password",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
] as const;

function record(url: URL | null) {
  if (!url) {
    return null;
  }
  return {
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    username: url.username,
    password: url.password,
    host: url.host,
    hostname: url.hostname,
    port: url.port,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  };
}

function isPair(value: unknown): value is [string, string] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "string" &&
    typeof value[1] === "string"
  );
}

function urlOperation(op: string, input: string, arg?: string) {
  switch (op) {
    case "parse":
      return record(URL.parse(input, arg));
    case "canParse":
      return URL.canParse(input, arg);
    case "query":
      return [...new URLSearchParams(input)];
    case "encode": {
      const pairs = parseJson(input);
      if (!Array.isArray(pairs) || !pairs.every(isPair)) {
        return null;
      }
      const query = new URLSearchParams(pairs).toString();
      if (arg === undefined) {
        return query;
      }
      // Update the URL in this call to avoid sending the encoded query back twice.
      const url = new URL(arg);
      url.search = query;
      return record(url);
    }
    default: {
      const field = fields.find((key) => key === op);
      if (!field || arg === undefined) {
        return null;
      }
      const url = new URL(input);
      url[field] = arg;
      return record(url);
    }
  }
}

// A synchronous callback runs inside the worker. The guest supplies a fresh
// null-prototype result slot so no returned WASM handle has to survive the call.
export function urlBinding(vm: QuickJS, undefinedHandle: JSValueHandle) {
  return (box: JSValueHandle, op: JSValueHandle, input: JSValueHandle, arg: JSValueHandle) => {
    if (!op.isString || !input.isString || !(arg.isUndefined || arg.isString)) {
      return undefinedHandle;
    }
    const value = urlOperation(
      op.toString(),
      input.toString().slice(1),
      arg.isUndefined ? undefined : arg.toString().slice(1),
    );
    using result = vm.newString(JSON.stringify(value));
    box.setProp("value", result);
    return undefinedHandle;
  };
}

// The guest owns the entire object graph, including live iterators. Only
// parsing, URL setters and form encoding depend on the host's URL implementation.
export const urlPrelude = `
{
  const urls = new WeakMap()
  const params = new WeakMap()

  function run(op, input, arg) {
    // Bound synchronous work before copying either string out of the VM.
    const limit = 1024 * 1024
    if (input.length > limit || arg?.length > limit)
      throw new RangeError("URL input exceeds " + limit + " code units")
    const box = { __proto__: null }
    // quickjs-wasi decodes a leading U+FEFF as a BOM. Prefix each string
    // with an ASCII byte and remove it after crossing the boundary.
    urlOp(box, op, ":" + input, arg === undefined ? undefined : ":" + arg)
    return parse(box.value)
  }

  function string(value) {
    if (typeof value === "symbol") throw new TypeError("Cannot convert symbol to string")
    return String(value).toWellFormed()
  }

  function required(args, count) {
    if (args.length < count) throw new TypeError("Missing argument")
  }

  function pairs(init) {
    if (init === undefined || init === "") return []
    if (init === null || (typeof init !== "object" && typeof init !== "function"))
      return run("query", string(init))
    if (init[Symbol.iterator] == null) {
      const entries = new Map()
      for (const key of Reflect.ownKeys(init)) {
        if (Object.prototype.propertyIsEnumerable.call(init, key)) entries.set(string(key), string(init[key]))
      }
      return [...entries]
    }
    const result = []
    for (const pair of init) {
      if (pair == null || typeof pair === "string" || typeof pair[Symbol.iterator] !== "function")
        throw new TypeError("Expected a query pair")
      const entry = Array.from(pair, string)
      if (entry.length !== 2) throw new TypeError("Expected a query pair")
      result.push(entry)
    }
    return result
  }

  function edit(self) {
    const state = params.get(self)
    if (state.owner) state.owner.dirty = true
    return state
  }

  function list(self) { return params.get(self).list }

  // Node's iterators can see newly appended pairs even after returning done.
  // Keep the index across replacements of the entire query by search or href.
  function iterate(self, index) {
    const state = params.get(self)
    if (!state) throw new TypeError("Expected URLSearchParams")
    let cursor = 0
    return {
      __proto__: Iterator.prototype,
      next() {
        if (cursor >= state.list.length) return { value: undefined, done: true }
        const pair = state.list[cursor++]
        return { value: index === undefined ? pair.slice() : pair[index], done: false }
      }
    }
  }

  class URLSearchParams {
    constructor(init = undefined) { params.set(this, { list: pairs(init), owner: null }) }
    get size() { return list(this).length }

    append(name, value) {
      required(arguments, 2)
      const pair = [string(name), string(value)]
      edit(this).list.push(pair)
    }

    set(name, value) {
      required(arguments, 2)
      name = string(name)
      value = string(value)
      const state = edit(this)
      let found = false
      state.list = state.list.filter(pair => {
        if (pair[0] !== name) return true
        if (found) return false
        found = true
        pair[1] = value
        return true
      })
      if (!found) state.list.push([name, value])
    }

    delete(name, value = undefined) {
      required(arguments, 1)
      name = string(name)
      if (value !== undefined) value = string(value)
      const state = edit(this)
      state.list = state.list.filter(([k, v]) =>
        k !== name || (value !== undefined && value !== v))
    }

    sort() { edit(this).list.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) }

    get(name) {
      required(arguments, 1)
      name = string(name)
      return list(this).find(([k]) => k === name)?.[1] ?? null
    }

    getAll(name) {
      required(arguments, 1)
      name = string(name)
      return list(this).filter(([k]) => k === name).map(([, v]) => v)
    }

    has(name, value = undefined) {
      required(arguments, 1)
      name = string(name)
      if (value !== undefined) value = string(value)
      return list(this).some(([k, v]) => k === name && (value === undefined || v === value))
    }

    toString() { return serialize(list(this)) }
    entries() { return iterate(this) }
    keys() { return iterate(this, 0) }
    values() { return iterate(this, 1) }
    forEach(callback, receiver = undefined) {
      if (typeof callback !== "function") throw new TypeError("Expected a callback")
      for (const [key, value] of iterate(this)) callback.call(receiver, value, key, this)
    }
  }

  function serialize(items, href) {
    const value = run("encode", stringify(items), href)
    if (value === null) throw new TypeError("Invalid query pairs")
    return value
  }

  // Coalesce multiple edits to the same list until a URL field is read.
  function current(state) {
    if (state.dirty) {
      state.record = serialize(list(state.params), state.record.href)
      state.dirty = false
    }
    return state.record
  }

  function read(op, args) {
    required(args, 1)
    return run(op, string(args[0]), args[1] === undefined ? undefined : string(args[1]))
  }

  function initialize(url, args) {
    const record = read("parse", args)
    if (!record) return null
    urls.set(url, { record, params: null, dirty: false })
    return url
  }

  function replaceQuery(state, record) {
    if (state.params) params.get(state.params).list = pairs(record.search)
    state.dirty = false
    state.record = record
  }

  class URL {
    constructor(input, base = undefined) {
      if (!initialize(this, arguments)) throw new TypeError("Invalid URL")
    }

    static canParse(input, base = undefined) { return read("canParse", arguments) }
    static parse(input, base = undefined) {
      return initialize(Object.create(URL.prototype), arguments)
    }

    get href() { return current(urls.get(this)).href }
    set href(value) {
      const record = run("parse", string(value))
      if (!record) throw new TypeError("Invalid URL")
      replaceQuery(urls.get(this), record)
    }

    get searchParams() {
      const state = urls.get(this)
      if (!state.params) {
        state.params = new URLSearchParams(state.record.search)
        params.get(state.params).owner = state
      }
      return state.params
    }

    get origin() { return current(urls.get(this)).origin }
    toString() { return current(urls.get(this)).href }
    toJSON() { return current(urls.get(this)).href }
  }

  for (const key of ${JSON.stringify(fields)}) {
    Object.defineProperty(URL.prototype, key, {
      configurable: true, enumerable: true,
      get() { return current(urls.get(this))[key] },
      set(value) {
        value = string(value)
        const state = urls.get(this)
        if (key === "search") replaceQuery(state, run(key, state.record.href, value))
        else state.record = run(key, current(state).href, value)
      }
    })
  }

  Object.defineProperty(URLSearchParams.prototype, Symbol.iterator, {
    value: URLSearchParams.prototype.entries, configurable: true, writable: true
  })
  for (const cls of [URL, URLSearchParams]) {
    for (const key of Object.getOwnPropertyNames(cls.prototype)) {
      if (key !== "constructor") Object.defineProperty(cls.prototype, key, { enumerable: true })
    }
    Object.defineProperty(cls.prototype, Symbol.toStringTag, { value: cls.name, configurable: true })
    Object.defineProperty(globalThis, cls.name, { value: cls, writable: true, configurable: true })
  }
}
`;
