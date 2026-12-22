import { urlPrelude } from "./url.js";

// Serialize arguments in the guest so getters cannot re-enter the VM during a host call.
export const bootstrap = `((code, input, names, call, output, urlOp) => {
  const { parse, stringify } = JSON
  ${urlPrelude}
  const NativePromise = Promise
  const NativeUint8Array = Uint8Array
  const pending = Object.create(null)
  let nextId = 1
  const encode = value => {
    // The replacer's receiver is the containing object. Track its path in
    // the same pass so reporting an error never reads getters a second time.
    const stack = []
    return stringify(value, function (key, v) {
      if (v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v))
        return v
      while (stack.length && stack.at(-1).value !== this) stack.pop()
      stack.push({ key, value: v })
      const promise = v instanceof NativePromise
      if (typeof v === "object" && !promise && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer))
        return v

      let path = "$"
      for (let i = 1; i < stack.length; i++) {
        const k = stack[i].key
        if (Array.isArray(stack[i - 1].value)) path += "[" + k + "]"
        else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)) path += "." + k
        else path += "[" + stringify(k) + "]"
      }
      const actual = promise ? "Promise"
        : typeof v === "number" ? String(v)
        : typeof v === "object" ? Object.prototype.toString.call(v).slice(8, -1)
        : typeof v
      const hint = v === undefined ? ". Omit the field or use null."
        : promise ? ". Use await before including this value in JSON."
        : v instanceof NativeUint8Array ? ". Use Array.from(bytes) inside JSON or return the bytes directly."
        : ""
      throw new TypeError("Expected a JSON value at " + path + ", got " + actual + hint)
    })
  }

  const invoke = async (name, ...args) => {
    const encoded = encode(args)
    const id = nextId++
    let resolve, reject
    const promise = new NativePromise((res, rej) => {
      resolve = res
      reject = rej
    })
    pending[id] = { resolve, reject }
    try {
      call(id, name, encoded)
    } catch (error) {
      delete pending[id]
      throw error
    }
    const reply = await promise
    if (typeof reply === "string") return parse(reply)
    return { ...parse(reply.metadata), data: new NativeUint8Array(reply.bytes) }
  }
  const settle = (id, ok, value) => {
    const entry = pending[id]
    if (!entry) return
    delete pending[id]
    if (ok) entry.resolve(value)
    else entry.reject(value)
  }
  const bindings = parse(names)
  for (const name of bindings) {
    if (name === "mcp.call" || name.startsWith("mcpCatalog.") ||
        name.startsWith("execution.") || name.startsWith("history.")) continue
    globalThis[name] = (...args) => invoke(name, ...args)
  }

  if (bindings.includes("mcp.call")) {
    globalThis.mcpCatalog = Object.freeze({
      servers: (...args) => invoke("mcpCatalog.servers", ...args),
      tools: (server, options = {}, ...rest) => invoke("mcpCatalog.tools", server, options, ...rest),
      search: (query, options = {}, ...rest) => invoke("mcpCatalog.search", query, options, ...rest),
      describe: (server, tool, options = {}, ...rest) => invoke("mcpCatalog.describe", server, tool, options, ...rest),
    })
    // Promise resolution and JSON serialization probe these names implicitly.
    const available = key => typeof key === "string" && key !== "then" && key !== "toJSON"
    class McpReply {
      constructor({isError, source}) {
        this.isError = isError
        this.source = byteSource(source)
        Object.freeze(this)
      }
      json() { return this.source.json() }
    }
    const callTool = async (...args) => new McpReply(await invoke("mcp.call", ...args))
    globalThis.mcp = new Proxy(callTool, {
      get(_, server) {
        if (!available(server)) return undefined
        return new Proxy(Object.create(null), {
          get(_, tool) {
            if (available(tool)) return (...args) => callTool(server, tool, ...args)
          }
        })
      }
    })
  }

  if (bindings.includes("history.query")) {
    globalThis.history = Object.freeze({
      query: (...args) => invoke("history.query", ...args),
      schema: () => invoke("history.schema"),
    })
  }

  class ByteSource {
    constructor(ref) { Object.assign(this, ref); Object.freeze(this) }
    async bytes() { return (await invoke("execution.collect", this, "bytes")).data }
    text() { return invoke("execution.collect", this, "text") }
    async json() { return parse(await this.text()) }
  }
  globalThis.file = path => new ByteSource({ type: "file", path })
  const handles = new WeakSet()
  if (bindings.includes("execution.cancel")) {
    class Reader {
      #read
      #cursor
      #pending = NativePromise.resolve()
      constructor(read, cursor) {
        this.#read = read
        this.#cursor = cursor
      }
      get cursor() { return this.#cursor }
      read(options = {}) {
        const reading = this.#pending.then(async () => {
          const { next, ...item } = await this.#read(this.#cursor, options)
          this.#cursor = next
          return item
        })
        this.#pending = reading.then(() => {}, () => {})
        return reading
      }
    }
    class StreamReader extends Reader {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const item = await this.read()
          if (item.status === "eof") return
          yield item.data
        }
      }
    }
    class Readable extends ByteSource {
      byteReader({ cursor = 0 } = {}) {
        return new StreamReader((offset, options) => invoke("execution.read", this, offset, options, "bytes"), cursor)
      }
      textReader({ cursor = 0 } = {}) {
        return new StreamReader((offset, options) => invoke("execution.read", this, offset, options, "text"), cursor)
      }
    }
    class Output extends Readable {
      async snapshot() { return new Readable(await invoke("execution.snapshot", this)) }
    }
    class ReplySource extends Readable {
      get content() { return new Content(this.id, this.attachment) }
    }
    class Content {
      #id
      #attachment
      constructor(id, attachment = null) {
        this.#id = id
        this.#attachment = attachment
      }
      reader({ cursor = null } = {}) {
        return new Reader(async (position, options) => {
          const chunk = await invoke("execution.content", this.#id, this.#attachment, position, options)
          for (const part of chunk.parts) {
            if (part.type === "reference" && part.reference.source) {
              part.reference.source = byteSource(part.reference.source)
            }
          }
          return chunk
        }, cursor)
      }
    }
    class Execution {
      constructor(id) {
        if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("Invalid execution ID")
        this.id = id
        handles.add(this)
        Object.freeze(this)
      }
      get stdout() { return new Output({ type: "output", id: this.id, stream: "stdout" }) }
      get stderr() { return new Output({ type: "output", id: this.id, stream: "stderr" }) }
      get output() { return new Output({ type: "output", id: this.id, stream: "output" }) }
      get content() { return new Content(this.id) }
      status() { return invoke("execution.status", this.id) }
      async outcome() {
        const reply = await invoke("execution.outcome", this.id)
        const { status } = reply
        const data = reply.executionId === undefined ? reply.data : new Execution(reply.executionId)
        if (status === "succeeded") return { status, value: data }
        if (status === "failed") return { status, error: data }
        return { status }
      }
      async result() {
        const outcome = await this.outcome()
        if (outcome.status === "succeeded") return outcome.value
        const failure = new Error("Execution " + this.id + " " + outcome.status, { cause: outcome.error })
        failure.name = outcome.status === "failed" ? "ExecutionFailed" : "ExecutionCancelled"
        failure.id = this.id
        throw failure
      }
      cancel() { return invoke("execution.cancel", this.id) }
      release() { return invoke("execution.release", this.id) }
    }
    // A reference passed through JSON needs its methods restored explicitly.
    globalThis.byteSource = ref => {
      if (ref.type === "reply") return new ReplySource(ref)
      if (ref.type === "output") return new Output(ref)
      if (ref.type === "snapshot" || ref.type === "attachment") return new Readable(ref)
      return new ByteSource(ref)
    }
    globalThis.execution = id => new Execution(id)
    if (bindings.includes("bash")) globalThis.bash = async (...args) => new Execution(await invoke("bash", ...args))
    if (bindings.includes("execution.spawn")) globalThis.spawn = async spec => new Execution(await invoke("execution.spawn", spec))
  }

  globalThis.image = source => {
    if (source?.type === "output")
      throw new TypeError("Use image(await stream.snapshot()) for process output")
    output(encode(source), "image")
  }
  globalThis.notify = message => {
    if (typeof message !== "string") throw new TypeError("Expected a notification string")
    output(message, "notify")
  }
  globalThis.text = value => {
    if (value === undefined)
      throw new TypeError("text() received undefined. If a command is still running, use return await list() to find its process ID, then return execution(id) to see its output.")
    output(typeof value === "string" ? value : encode(value))
  }
  const AsyncFunction = (async () => {}).constructor
  const main = (async () => {
    let body
    try {
      body = new AsyncFunction("input", code)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      // A lexical declaration can shadow input. Omit the parameter name
      // while keeping arguments[0] and the script's directive prologue.
      body = new AsyncFunction(code)
    }
    const value = await body(parse(input))
    if (handles.has(value)) return value.id
    if (value instanceof NativeUint8Array) return value.slice().buffer
    return value === undefined ? "null" : encode(value)
  })()
  return { main, settle }
})`;
