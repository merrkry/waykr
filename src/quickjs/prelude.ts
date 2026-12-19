// Keep serialization in the guest. Host callbacks only receive strings, never
// arbitrary guest objects whose getters could re-enter the VM.
export const bootstrap = `((code, input, names, call, output) => {
  const { parse, stringify } = JSON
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
      if (typeof v === "object" && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer))
        return v

      let path = "$"
      for (let i = 1; i < stack.length; i++) {
        const k = stack[i].key
        if (Array.isArray(stack[i - 1].value)) path += "[" + k + "]"
        else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)) path += "." + k
        else path += "[" + stringify(k) + "]"
      }
      const actual = typeof v === "number" ? String(v)
        : typeof v === "object" ? Object.prototype.toString.call(v).slice(8, -1)
        : typeof v
      const hint = v === undefined ? ". Omit the field or use null."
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
    if (name !== "mcp.call" && !name.startsWith("execution.") && !name.startsWith("history.")) globalThis[name] = (...args) => invoke(name, ...args)
  }

  if (bindings.includes("mcp.call")) {
    // Promise resolution and JSON serialization probe these names implicitly.
    const available = key => typeof key === "string" && key !== "then" && key !== "toJSON"
    const callTool = (...args) => invoke("mcp.call", ...args)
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
      #source
      #offset
      #pending = Promise.resolve()
      constructor(source, offset) {
        this.#source = source
        this.#offset = offset
      }
      get cursor() { return this.#offset }
      read(options = {}) {
        const reading = this.#pending.then(async () => {
          const { next, status, data } = await invoke("execution.read", this.#source, this.#offset, options)
          this.#offset = next
          return status === "data" ? { status, data } : { status }
        })
        this.#pending = reading.then(() => {}, () => {})
        return reading
      }
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const item = await this.read()
          if (item.status === "eof") return
          yield item.data
        }
      }
    }
    class Output extends ByteSource {
      reader({ cursor = 0 } = {}) { return new Reader(this, cursor) }
    }
    class Execution {
      constructor(id, initial) {
        if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("Invalid execution ID")
        this.id = id
        handles.add(this)
        if (initial) {
          const { stdout, stderr, combined, ...fields } = initial
          Object.assign(this, fields)
          for (const ref of [stdout, stderr, combined])
            Object.defineProperty(this, ref.stream, { value: new Output(ref), enumerable: true })
          Object.defineProperty(this, "chunk", { value: initial.output ?? initial.preview })
        }
        Object.freeze(this)
      }
      get stdout() { return new Output({ type: "output", id: this.id, stream: "stdout" }) }
      get stderr() { return new Output({ type: "output", id: this.id, stream: "stderr" }) }
      get combined() { return new Output({ type: "output", id: this.id, stream: "combined" }) }
      next(options = {}) { return invoke("execution.next", this.id, options) }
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
      async observe(options = {}) {
        const { data, ...state } = await invoke("execution.observe", this.id, options)
        if (state.output) state.output.data = data
        return state
      }
      cancel() { return invoke("execution.cancel", this.id) }
      release() { return invoke("execution.release", this.id) }
    }
    // A reference passed through JSON needs its methods restored explicitly.
    globalThis.byteSource = ref => ref.type === "output" ? new Output(ref) : new ByteSource(ref)
    globalThis.execution = id => new Execution(id)
    if (bindings.includes("bash")) globalThis.bash = async (...args) => {
      const initial = await invoke("bash", ...args)
      return new Execution(initial.id, initial)
    }
    globalThis.snapshot = async ref => new Output(await invoke("snapshot", ref))
    if (bindings.includes("execution.spawn")) globalThis.spawn = async spec => new Execution(await invoke("execution.spawn", spec))
  }

  globalThis.image = source => {
    if (source?.type === "output" && source.until === undefined)
      throw new TypeError("Use image(await snapshot(stream)) for process output")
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
    const value = await new AsyncFunction("input", code)(parse(input))
    if (handles.has(value)) return value.id
    if (value instanceof NativeUint8Array) return value.slice().buffer
    return value === undefined ? "null" : encode(value)
  })()
  return { main, settle }
})`;
