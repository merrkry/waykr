import { streamPrelude } from "./streams.js";
import { valuePrelude } from "./values.js";
import { urlPrelude } from "./url.js";

// Serialize arguments in the guest so getters cannot re-enter the VM during a host call.
export const bootstrap = `((code, input, names, call, output, urlOp) => {
  const { parse, stringify } = JSON
  ${urlPrelude}
  const NativePromise = Promise
  const NativeUint8Array = Uint8Array
  const pending = Object.create(null)
  let nextId = 1
  const encode = (value, plain = false) => {
    // The replacer's receiver is the containing object. Track its path in
    // the same pass so reporting an error never reads getters a second time.
    const stack = []
    return stringify(value, function (key, v) {
      if (v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v))
        return v
      while (stack.length && stack.at(-1).value !== this) stack.pop()
      stack.push({ key, value: v })
      const promise = v instanceof NativePromise
      if (typeof v === "object" && !promise && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer)) {
        if (!plain || Array.isArray(v)) return v
        const proto = Object.getPrototypeOf(v)
        if (proto === Object.prototype || proto === null) return v
      }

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

  class McpReply {
    constructor({isError, source}) {
      this.isError = isError
      this.source = byteSource(source)
      Object.freeze(this)
    }
    json() { return this.source.json() }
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
    const callTool = async (...args) => execution(await invoke("mcp.call", ...args))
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
  const handles = new WeakSet()
  const observations = new WeakMap()
  const endpoints = new WeakMap()
  if (bindings.includes("execution.cancel")) {
  ${streamPrelude}
    class ReplySource extends Readable {
      get content() { return new Content(this.id) }
    }
    class Publication extends Readable {
      async value() {
        const {format, data} = await invoke("execution.value", this)
        return format === "bytes" ? data : parse(new TextDecoder().decode(data))
      }
    }
    globalThis.publish = async (value, ...args) => {
      const body = value instanceof NativeUint8Array
        ? {type:"inline", base64:value.toBase64()}
        : encode(value, true)
      return new Publication(await invoke("execution.publish", body, ...args))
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
      get stdin() { return sink(this.id) }
      get content() { return new Content(this.id) }
      status() { return invoke("execution.status", this.id) }
      async publication(label) { return new Publication(await invoke("execution.publication", this.id, label)) }
      async publications(after = 0) { return (await invoke("execution.publications", this.id, after)).map(byteSource) }
      observe() {
        if (!handles.has(this)) throw new TypeError("Expected an execution handle")
        const request = Object.freeze(Object.create(null))
        observations.set(request, this.id)
        return request
      }
      async outcome() {
        const reply = await invoke("execution.outcome", this.id)
        const { status } = reply
        const data = reply.structured ? restore(reply.structured,reply.data)
          : reply.executionId === undefined ? reply.data : new Execution(reply.executionId)
        if (reply.kind === "mcp") return { status, value: new McpReply(data) }
        if (reply.streams === "merged") return { status, value: {...data, output:this.output} }
        if (reply.streams === "separate") return { status, value: {...data, stdout:this.stdout,stderr:this.stderr} }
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
      children() { return invoke("execution.children", this.id) }
      cancel(...args) { return invoke("execution.cancel", this.id,...args) }
      release() { return invoke("execution.release", this.id) }
    }
    // A reference passed through JSON needs its methods restored explicitly.
    globalThis.byteSource = ref => {
      if (ref.type === "publication") return new Publication(ref)
      if (ref.type === "reply") return new ReplySource(ref)
      if (ref.type === "output") return new Output(ref)
      return new Readable(ref)
    }
    globalThis.execution = id => new Execution(id)
    globalThis.lookup = async label => new Execution(await invoke("execution.lookup", label))
    if (bindings.includes("execution.spawn")) {
      globalThis.js = async (code, options = {}) => spawn({...options,runtime:"quickjs",code})
      globalThis.spawn = async spec => new Execution(await invoke("execution.spawn", processOptions(spec)))
    }
    if (bindings.includes("bash")) {
      globalThis.bash = async (command, ...args) =>
        new Execution(await invoke("bash", command, ...args.map(processOptions)))
      globalThis.connect = async (command, options = {}) => {
        if ("stdin" in options) throw new TypeError("connect opens interactive stdin")
        const stdin = {type:"interactive"}
        if (typeof command === "string") return bash(command, {...options, stdin, stderr:"separate"})
        if (!Array.isArray(command) || !command.length)
          throw new TypeError("Expected a shell command string or a nonempty argument array")
        const [executable, ...args] = command
        return spawn({...options, stdin, runtime:"process", executable, args})
      }
    }
  }

  ${valuePrelude}
  globalThis.displayImage = source => {
    if (source?.type === "output")
      throw new TypeError("Use displayImage(await stream.bytesSnapshot()) for process output")
    output(encode(source), "image")
  }
  globalThis.notify = message => {
    if (typeof message !== "string") throw new TypeError("Expected a notification string")
    output(message, "notify")
  }
  globalThis.text = value => {
    if (value === undefined)
      throw new TypeError("text() received undefined. If a command is still running, use return await list() to find its process ID, then return execution(id).observe() to see its output.")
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
    return encodeResult(await body(parse(input)))
  })()
  return { main, settle }
})`;
