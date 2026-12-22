// Guest code installed inside the execution bindings in the QuickJS prelude.
export const streamPrelude = String.raw`
    const now = Date.now
    const limit = 1048576
    const deadline = ({waitMs} = {}) => {
      if (waitMs === undefined) return undefined
      if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new RangeError("Invalid waitMs")
      return now() + waitMs
    }
    const encoder = new TextEncoder()
    const lf = NativeUint8Array.of(10)
    const decoder = () => new TextDecoder("utf-8", {fatal:true, ignoreBOM:true})
    const decode = (input, stream = false, codec = decoder()) => {
      try { return codec.decode(input, {stream}) }
      catch (cause) { throw new TypeError("Invalid UTF-8", {cause}) }
    }
    const offsetOf = cursor => typeof cursor === "number" ? cursor : cursor.offset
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

    // Keep a logical cursor and a separate position for page fetches. A failed
    // decode or short frame must leave the entire unconsumed prefix available.
    class Buffered {
      #source
      #cursor
      #fetched
      #tail = new NativeUint8Array()
      #queue
      #eof = false
      #decoder = decoder()
      constructor(owner, type, source, cursor) {
        this.#source = source
        this.#cursor = this.#fetched = freezeCursor(cursor)
        this.#queue = new Sequence(owner, {type,source})
      }
      get cursor() { return this.#cursor }
      #advance(size) {
        const offset = offsetOf(this.#cursor) + size
        this.#cursor = typeof this.#fetched === "number" ? offset
          : Object.freeze({offset, stamp:this.#fetched.stamp})
        this.#tail = this.#tail.subarray(size)
      }
      async #fetch(until, maxBytes = 65536) {
        const options = {maxBytes}
        if (until !== undefined) options.waitMs = Math.max(0, until - now())
        const item = await invoke("execution.read", this.#source, this.#fetched, options)
        if (!item) return false
        this.#eof = item.eof
        this.#fetched = item.next
        if (!item.data.length) return true
        const tail = this.#tail
        if (!tail.length) {
          this.#tail = item.data
        } else {
          // A record may span many pages. Grow geometrically, keeping at most
          // one extra page for a delimiter or data from the next record.
          const size = tail.length + item.data.length
          let page
          if (tail.byteOffset + size <= tail.buffer.byteLength){
            page = new NativeUint8Array(tail.buffer, tail.byteOffset, size)
          } else {
            const capacity = Math.max(size, Math.min(limit + 65536, Math.max(4096, 2 * tail.length)))
            page = new NativeUint8Array(capacity).subarray(0, size)
            page.set(tail)
          }
          page.set(item.data, tail.length)
          this.#tail = page
        }
        return true
      }
      async #fill(until) {
        if (this.#eof) return false
        const size = this.#tail.length
        if (!(await this.#fetch(until))) {
          const error = new Error("Read timed out")
          error.name = "TimeoutError"
          throw error
        }
        return this.#tail.length > size
      }
      #frame(length) {
        const frame = this.#tail.slice(0, length)
        this.#advance(length)
        return frame
      }
      readExactly(length, options) {
        if (options === undefined && !this.#queue.busy && Number.isSafeInteger(length) && length >= 0 &&
            length <= limit && length <= this.#tail.length) {
          return NativePromise.resolve(this.#frame(length))
        }
        return this.#queue.run(async () => {
          if (!Number.isSafeInteger(length) || length < 0 || length > limit)
            throw new RangeError("Expected 0 to 1048576 bytes")
          const until = deadline(options)
          while (this.#tail.length < length) {
            if (!(await this.#fill(until))) throw new Error("Unexpected EOF")
          }
          return this.#frame(length)
        })
      }
      readLine(options) { return this.record("\n", null, options) }
      readUntil(delimiter, options) {
        if (delimiter instanceof NativeUint8Array && delimiter.length <= limit)
          delimiter = delimiter.slice()
        return this.record(delimiter, null, options)
      }
      #line(end, transform) {
        const text = decode(this.#tail.subarray(0, end), false, this.#decoder)
        const value = transform ? transform(text) : text
        this.#advance(end)
        return value
      }
      record(delimiter, transform, options) {
        // A prefetched complete record needs no I/O or extra turn in the
        // promise queue. Never skip an earlier pending read.
        if (options === undefined && !this.#queue.busy && delimiter === "\n") {
          const end = this.#tail.indexOf(10) + 1
          if (end && end <= limit) {
            try { return NativePromise.resolve(this.#line(end, transform)) }
            catch (err) { return NativePromise.reject(err) }
          }
        }
        return this.#queue.run(async () => {
          const until = deadline(options)
          const binary = delimiter instanceof NativeUint8Array
          if (!binary && (typeof delimiter !== "string" || !delimiter.isWellFormed()))
            throw new TypeError("Expected a string or Uint8Array delimiter")
          if (!delimiter.length) throw new TypeError("Expected a nonempty delimiter")
          if (delimiter.length > limit) throw new RangeError("Delimiter too large")
          const sep = binary ? delimiter : delimiter === "\n" ? lf : encoder.encode(delimiter)
          if (sep.length > limit) throw new RangeError("Delimiter too large")
          // Carry a partial delimiter across page boundaries. The prefix table
          // handles overlapping matches. LF and other single bytes need none.
          const prefix = sep.length === 1 ? null : new Uint32Array(sep.length)
          for (let i=1,j=0; i<sep.length; i++) {
            while (j && sep[i] !== sep[j]) j = prefix[j-1]
            if (sep[i] === sep[j]) j++
            prefix[i] = j
          }
          let index = 0, matched = 0
          for (;;) {
            if (!prefix) {
              const end = this.#tail.indexOf(sep[0], index)
              index = end < 0 ? this.#tail.length : end + 1
              matched = end < 0 ? 0 : 1
            } else {
              while (index < this.#tail.length && matched !== sep.length) {
                if (!matched) {
                  const first = this.#tail.indexOf(sep[0], index)
                  if (first < 0) { index = this.#tail.length; break }
                  index = first
                }
                const byte = this.#tail[index++]
                while (matched && byte !== sep[matched]) matched = prefix[matched-1]
                if (byte === sep[matched]) matched++
              }
            }
            if (index > limit) throw new RangeError("Record exceeds 1 MiB")
            if (matched === sep.length) break
            if (!(await this.#fill(until))) {
              // A snapshot of a live stream can end partway through a record.
              if (!index || (this.#source.type === "snapshot" && !this.#source.eof))
                return transform ? {done:true} : null
              break
            }
          }
          return binary ? this.#frame(index) : this.#line(index, transform)
        })
      }
      readChunk(format, options) {
        return this.#queue.run(async () => {
          const {maxBytes = 65536, waitMs} = options
          if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > limit)
            throw new RangeError("Invalid byte range")
          const until = deadline({waitMs})
          for (;;) {
            const size = Math.min(this.#tail.length, maxBytes)
            if (size && format === "bytes") return {status:"data", data:this.#frame(size)}
            if (size) {
              const final = size === this.#tail.length && this.#eof &&
                (this.#source.type !== "snapshot" || this.#source.eof)
              const data = decode(this.#tail.subarray(0, size), !final)
              if (data.length) {
                this.#advance(encoder.encode(data).length)
                return {status:"data", data}
              }
            }
            if (this.#eof && this.#tail.length === size) return {status:"eof"}
            if (size === maxBytes) throw new RangeError("Increase maxBytes to fit a UTF-8 character")
            if (!(await this.#fetch(until, maxBytes - size))) return {status:"pending"}
          }
        })
      }
    }

    class Lines {
      #reader
      #convert
      constructor(source, cursor, json) {
        this.#reader = new Buffered(this, json ? "jsonLines" : "lines", source, cursor)
        this.#convert = line => {
          const value = line.replace(/\r?\n$/, "")
          return {done:false, value:json ? parse(value) : value}
        }
      }
      get cursor() { return this.#reader.cursor }
      [Symbol.asyncIterator]() { return this }
      next() { return this.#reader.record("\n", this.#convert) }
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

    class RecordReader {
      #buffer
      constructor(source, cursor, format) {
        const type = format === "bytes" ? "byteReader" : format === "text" ? "textReader" : "reader"
        this.#buffer = new Buffered(this, type, source, cursor)
      }
      get cursor() { return this.#buffer.cursor }
      readLine(options) { return this.#buffer.readLine(options) }
      readUntil(delimiter, options) { return this.#buffer.readUntil(delimiter, options) }
      readExactly(length, options) { return this.#buffer.readExactly(length, options) }
      readBytes(options = {}) { return this.#buffer.readChunk("bytes", options) }
      readText(options = {}) { return this.#buffer.readChunk("text", options) }
    }

    class StreamReader extends RecordReader {
      #format
      constructor(source, cursor, format) {
        super(source, cursor, format)
        this.#format = format
      }
      read(options) { return this.#format === "text" ? this.readText(options) : this.readBytes(options) }
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const item = await this.read()
          if (item.status === "eof") return
          yield item.data
        }
      }
    }

    class Readable extends ByteSource {
      reader({cursor = 0} = {}) { return new RecordReader(this, cursor) }
      byteReader({ cursor = 0 } = {}) { return new StreamReader(this, cursor, "bytes") }
      textReader({ cursor = 0 } = {}) { return new StreamReader(this, cursor, "text") }
      lines({cursor = 0} = {}) { return new Lines(this, cursor, false) }
      jsonLines({cursor = 0} = {}) { return new Lines(this, cursor, true) }
      async pipeTo(stdin, {preventClose = false} = {}) {
        if (!(stdin instanceof Sink)) throw new TypeError("Expected a process stdin")
        for await (const bytes of this.byteReader()) await stdin.write(bytes)
        if (!preventClose) await stdin.end()
      }
    }
    globalThis.file = path => {
      if (typeof path !== "string") throw new TypeError("Expected a file path string. Use await for promises.")
      return new Readable({type:"file", path})
    }

    class Output extends Readable {
      async snapshot() { return new Readable(await invoke("execution.snapshot", this)) }
      async checkpoint({cursor = 0} = {}) {
        const snap = await this.snapshot()
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > snap.until) throw new RangeError("Invalid cursor")
        const byteLength = snap.until - cursor
        if (byteLength > limit) throw new RangeError("Checkpoint exceeds 1 MiB")
        const reader = snap.textReader({cursor})
        let text = ""
        for await (const part of reader) text += part
        return {text, cursor:reader.cursor, byteLength, eof:snap.eof}
      }
    }`;
