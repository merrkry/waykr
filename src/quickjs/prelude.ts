// Keep serialization in the guest. Host callbacks only receive strings, never
// arbitrary guest objects whose getters could re-enter the VM.
export const bootstrap = `(async (code, input, names, call, output) => {
  const { parse, stringify } = JSON
  const encode = value => stringify(value, (_, v) => {
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer ||
        (typeof v === "number" && !Number.isFinite(v)) ||
        typeof v === "undefined" || typeof v === "function" || typeof v === "symbol")
      throw new TypeError("Expected a JSON value")
    return v
  })

  const invoke = async (name, ...args) => {
    const reply = await call(name, encode(args))
    if (typeof reply === "string") return parse(reply)
    return { ...parse(reply.metadata), data: new Uint8Array(reply.bytes) }
  }
  const bindings = parse(names)
  for (const name of bindings) {
    if (!name.startsWith("execution.")) globalThis[name] = (...args) => invoke(name, ...args)
  }

  if (bindings.includes("execution.spawn")) {
    class Execution {
      constructor(id) {
        if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("Invalid execution ID")
        this.id = id
        Object.freeze(this)
      }
      async outcome() {
        const { status, data } = await invoke("execution.outcome", this.id)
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
    globalThis.execution = id => new Execution(id)
    globalThis.spawn = async spec => new Execution(await invoke("execution.spawn", spec))
  }

  globalThis.file = path => ({ type: "file", path })
  globalThis.image = source => {
    if (source?.type === "output" && source.until === undefined)
      throw new TypeError("Use image(await snapshot(stream)) for process output")
    output(encode(source), true)
  }
  globalThis.text = value => output(typeof value === "string" ? value : encode(value))
  const AsyncFunction = (async () => {}).constructor
  const value = await new AsyncFunction("input", code)(parse(input))
  if (value instanceof Uint8Array) return value.slice().buffer
  return value === undefined ? "null" : encode(value)
})`;
