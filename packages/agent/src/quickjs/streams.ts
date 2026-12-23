// Guest code installed inside the execution bindings in the QuickJS prelude.
export const streamPrelude = String.raw`
    const limit = 1048576
    const freezeCursor = cursor => typeof cursor === "number"
      ? cursor
      : Object.freeze({offset:cursor.offset, stamp:cursor.stamp})

    // Calls on one reader or sink run in submission order. A failure only
    // rejects that call. Idle endpoints can be resumed in another script.
    class Sequence {
      #pending
      constructor(owner, ref) {
        this.ref = ref
        endpoints.set(owner, this)
      }
      get busy() { return this.#pending !== undefined }
      run(fn) {
        const work = (this.#pending ?? NativePromise.resolve()).then(fn)
        const finish = () => { if (this.#pending === tail) this.#pending = undefined }
        const tail = this.#pending = work.then(finish, finish)
        return work
      }
    }

    class Content {
      #id
      #attachment
      constructor(id, attachment = null) {
        this.#id = id
        this.#attachment = attachment
        endpoints.set(this, {ref:{type:"content", id, attachment}})
      }
      reader({cursor = null} = {}) {
        return new ContentReader(this.#id, this.#attachment, cursor)
      }
    }

    class ContentReader {
      #queue
      #cursor
      constructor(id, attachment, cursor) {
        this.#queue = new Sequence(this, {type:"contentReader", id, attachment})
        this.#cursor = cursor
      }
      get cursor() { return this.#cursor }
      read(options = {}) {
        return this.#queue.run(async () => {
          const {id,attachment} = this.#queue.ref
          const {next,...chunk} = await invoke("execution.content", id, attachment, this.#cursor, options)
          for (const part of chunk.parts) {
            if (part.type === "reference" && part.reference.source) {
              part.reference.source = byteSource(part.reference.source)
            }
          }
          this.#cursor = next
          return chunk
        })
      }
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const chunk = await this.read()
          if (chunk.parts.length || chunk.omittedBytes) yield chunk
          if (chunk.eof) return
        }
      }
    }

    const encodeInput = (value, size) => {
      if (typeof value === "string") {
        if (!value.isWellFormed()) throw new TypeError("Expected well-formed Unicode")
        return value
      }
      if (!(value instanceof NativeUint8Array)) throw new TypeError("Expected text or Uint8Array")
      if (value.length > size) throw new RangeError(size === limit
        ? "Inline stdin exceeds 1 MiB" : "stdin writes are limited to 65536 bytes")
      return {type:"inline", base64:value.toBase64()}
    }

    const processOptions = options => {
      if (options === undefined) return options
      if (typeof options !== "object" || options === null || Array.isArray(options))
        throw new TypeError("Expected an options object")
      const {stdin, ...rest} = options
      if (stdin instanceof NativeUint8Array || typeof stdin === "string")
        return {...rest, stdin:encodeInput(stdin, limit)}
      if (stdin === undefined) return rest
      return {...rest, stdin}
    }

    // Snapshot input synchronously, then submit calls in order even when
    // multiple handles for this process share one script.
    class Sink {
      #id
      #queue
      constructor(id) {
        this.#id = id
        this.#queue = new Sequence(this, {type:"stdin", id})
      }
      async #send(chunk, last) {
        const data = last && chunk === undefined ? undefined : encodeInput(chunk, 65536)
        return this.#queue.run(() => data === undefined
          ? invoke("close", this.#id)
          : invoke("write", this.#id, data, last))
      }
      write(data) { return this.#send(data, false) }
      end(data) { return this.#send(data, true) }
      close() { return this.end() }
    }

    const sinks = new Map()
    const sink = id => {
      if (!sinks.has(id)) sinks.set(id, new Sink(id))
      return sinks.get(id)
    }

    class StreamReader {
      #queue
      #cursor
      #format
      constructor(source, cursor, format) {
        this.#cursor = freezeCursor(cursor)
        this.#format = format
        this.#queue = new Sequence(this, {type:format === "text" ? "textReader" : "byteReader", source})
      }
      get cursor() { return this.#cursor }
      read(options = {}) {
        return this.#queue.run(async () => {
          const {source} = this.#queue.ref
          const {next, ...chunk} = await invoke("execution.read", source, this.#cursor, options, this.#format)
          this.#cursor = freezeCursor(next)
          return chunk
        })
      }
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const item = await this.read()
          if (item.status === "eof") return
          yield item.data
        }
      }
    }

    class Readable extends ByteSource {
      byteReader({cursor = 0} = {}) { return new StreamReader(this, cursor, "bytes") }
      textReader({cursor = 0} = {}) { return new StreamReader(this, cursor, "text") }
    }
    globalThis.file = path => {
      if (typeof path !== "string") throw new TypeError("Expected a file path string. Use await for promises.")
      return new Readable({type:"file", path})
    }

    class Output extends Readable {
      async bytesSnapshot() { return new Readable(await invoke("execution.snapshot", this)) }
    }`;
