// Guest result codec. The JSON tree is also the model's text view. A separate
// table describes objects in preorder, so ordinary keys can never impersonate
// execution handles, media, or built-in types. Binary slices share one transfer.
export const valuePrelude = String.raw`
  const views = [DataView, Uint8Array, Int8Array, Uint8ClampedArray, Int16Array,
    Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array]
  if (typeof Float16Array === "function") views.push(Float16Array)
  const errors = [TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError, AggregateError, Error]
  const opaque = [WeakMap, WeakSet, WeakRef, FinalizationRegistry, TextEncoder, TextDecoder, Iterator]
  const isBuffer = v => v instanceof ArrayBuffer || v instanceof SharedArrayBuffer
  const binaryView = v => isBuffer(v) ? new NativeUint8Array(v)
    : new NativeUint8Array(v.buffer, v.byteOffset, v.byteLength)
  class ImageValue {
    constructor(source) {
      if (source?.type === "output")
        throw new TypeError("Use image(await stream.bytesSnapshot()) for process output")
      if (isBuffer(source) || ArrayBuffer.isView(source)) this.source = binaryView(source)
      else if (["file","snapshot","result","attachment","publication"].includes(source?.type)) this.source = byteSource(source)
      else throw new TypeError("Expected image bytes, a file, snapshot, result, publication or attachment")
      Object.freeze(this)
    }
  }
  globalThis.image = source => new ImageValue(source)

  const pathKey = (base, key) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? base + "." + key : base + "[" + stringify(key) + "]"

  const encodeResult = value => {
    if (value === undefined) return "null"
    if (observations.has(value)) return observations.get(value)
    if (value instanceof NativeUint8Array && !(value.buffer instanceof SharedArrayBuffer))
      return value.slice().buffer

    const seen = new WeakMap(), tags = Object.create(null), images = [], chunks = []
    const buffers = new WeakMap()
    let index = 0, size = 0
    const store = bytes => {
      const offset = size
      chunks.push(bytes.slice())
      size += bytes.byteLength
      return offset
    }

    // Visit one property at a time in JSON enumeration order. The explicit
    // stack also gives us the error path without rereading any getters.
    const stack = []
    function path() {
      let result = "$"
      for (const frame of stack) {
        const i = frame.next - 1
        result = frame.keys ? pathKey(result,frame.keys[i]) : result + "[" + i + "]"
      }
      return result
    }
    function container(source, convert) {
      const array = Array.isArray(source)
      const target = array ? [] : Object.create(null)
      const keys = array ? null : Object.keys(source)
      stack.push({source, target, convert, keys, length:array ? source.length : keys.length, next:0})
      return target
    }
    function visit(v, key, custom = true) {
      if (v === null || typeof v === "string" || typeof v === "boolean" ||
          (Number.isFinite(v) && !Object.is(v, -0))) return v
      if (observations.has(v))
        throw new TypeError("Return job.observe() directly. Use job to include a handle at " + path())
      if (v instanceof NativePromise)
        throw new TypeError("Promise at " + path() + ". Use await before returning this value.")
      if (typeof v === "function" || typeof v === "symbol" || v instanceof Symbol)
        throw new TypeError("Cannot return " + (typeof v === "function" ? "function" : "symbol") + " at " + path())
      let convert
      if (typeof v === "object") {
        convert = v.toJSON
        if (custom && typeof convert === "function" && convert !== Date.prototype.toJSON && convert !== URL.prototype.toJSON)
          return visit(convert.call(v, key), key, false)
        if (v instanceof String || v instanceof Number || v instanceof Boolean || v instanceof BigInt)
          return visit(v.valueOf(), key, false)
      }
      const id = index++
      const tag = (kind, body) => { tags[id] = kind; return body }
      if (v === undefined) return tag("undefined", {type:"undefined"})
      if (typeof v === "number") return tag("number", {type:"number",value:Object.is(v,-0) ? "-0" : String(v)})
      if (typeof v === "bigint") return tag("bigint", {type:"bigint",value:String(v)})
      if (seen.has(v)) return tag("ref", {$ref:seen.get(v)})
      seen.set(v, id)
      const proto = Object.getPrototypeOf(v)
      if (Array.isArray(v) || proto === Object.prototype) return container(v,convert)
      if (proto === null) return tag("dictionary", container(v,convert))
      if (handles.has(v)) return tag("job", {executionId:v.id})
      const endpoint = endpoints.get(v)
      if (endpoint) {
        if (endpoint.busy) throw new TypeError("Pending I/O at " + path() + ". Use await before returning it.")
        const {ref} = endpoint
        return tag("endpoint", "cursor" in v ? {...ref, cursor:v.cursor} : ref)
      }
      if (v instanceof ByteSource) return tag("source", {...v})
      if (v instanceof McpReply) return tag("reply", {isError:v.isError,source:{...v.source}})
      if (v instanceof ImageValue) {
        const source = v.source
        const part = source instanceof NativeUint8Array
          ? {type:"inline",offset:store(source),length:source.byteLength} : {...source}
        const image = images.push(part) - 1
        return tag("image", {type:"image", image})
      }
      if (isBuffer(v) || ArrayBuffer.isView(v)) {
        const bytes = binaryView(v)
        const {buffer, byteLength} = bytes
        const shared = buffer instanceof SharedArrayBuffer
        const type = isBuffer(v) ? (shared ? "SharedArrayBuffer" : "ArrayBuffer")
          : views.find(C => v instanceof C).name
        // Never expose unrelated bytes backing a subarray. Complete views
        // can keep sharing one buffer, including a zero-length buffer.
        if (byteLength === buffer.byteLength) {
          if (buffers.has(buffer)) return tag("binary", {type,byteLength,bufferRef:buffers.get(buffer)})
          buffers.set(buffer,id)
        }
        return tag("binary", {type,byteLength,offset:store(bytes),...(shared && {shared})})
      }
      if (v instanceof Date) return tag("date", {type:"Date",value:v.toJSON()})
      if (v instanceof URL) return tag("url", {type:"URL",href:v.href})
      if (v instanceof URLSearchParams) return tag("query", {type:"URLSearchParams",entries:[...v]})
      if (v instanceof Headers) return tag("headers", {type:"Headers",entries:[...v]})
      if (v instanceof RegExp) return tag("regexp", {type:"RegExp",source:v.source,flags:v.flags,lastIndex:visit(v.lastIndex,"lastIndex")})
      if (v instanceof Map) return tag("map", {type:"Map",entries:visit([...v],"entries")})
      if (v instanceof Set) return tag("set", {type:"Set",values:visit([...v],"values")})
      if (v instanceof Error) {
        const fields = {name:v.name,message:v.message}
        for (const k of new Set(["stack","cause","errors", ...Object.keys(v)]))
          if (k in v && !Object.hasOwn(fields,k)) Object.defineProperty(fields,k,{value:v[k],enumerable:true})
        const type = errors.find(C => v instanceof C).name
        return tag("error", {type,fields:visit(fields,"fields")})
      }
      const builtin = opaque.find(C => v instanceof C)
      if (builtin || (Symbol.asyncIterator in v && "next" in v)) {
        const name = builtin?.name ?? "async iterator"
        throw new TypeError("Cannot return " + name + " at " + path() + ". Return its data instead.")
      }
      return container(v,convert)
    }
    const tree = visit(value, "")
    while (stack.length) {
      const frame = stack.at(-1)
      if (frame.next === frame.length) { stack.pop(); continue }
      const i = frame.next++
      const key = frame.keys ? frame.keys[i] : String(i)
      if (!frame.keys && !Object.hasOwn(frame.source,key)) {
        tags[index++] = "hole"
        frame.target[i] = {type:"hole"}
      } else {
        const child = key === "toJSON" ? frame.convert : frame.source[key]
        frame.target[key] = visit(child,key)
      }
    }
    if (!Object.keys(tags).length) return stringify(tree)
    const bytes = new NativeUint8Array(size)
    let offset = 0
    for (const part of chunks) { bytes.set(part, offset); offset += part.length }
    return {__proto__:null, metadata:stringify({value:tree,tags,images}), bytes:bytes.buffer}
  }

  const restore = ({value, tags, images}, bytes) => {
    const objects = [], hole = Symbol()
    function bufferFor(v) {
      if (v.bufferRef !== undefined) {
        const target = objects[v.bufferRef]
        return isBuffer(target) ? target : target.buffer
      }
      const end = v.offset + v.byteLength
      if (!v.shared) return bytes.slice(v.offset,end).buffer
      const buffer = new SharedArrayBuffer(v.byteLength)
      new NativeUint8Array(buffer).set(bytes.subarray(v.offset,end))
      return buffer
    }
    function visit(v) {
      if (v === null || typeof v !== "object") return v
      const id = objects.length
      objects.push(v)
      // Publish containers before visiting their children, including map keys
      // and error causes that can themselves point back to the container.
      switch (tags[id]) {
        case "ref": return objects[v.$ref]
        case "hole": return hole
        case "undefined": return undefined
        case "number": return Number(v.value)
        case "bigint": return BigInt(v.value)
        case "job": return objects[id] = execution(v.executionId)
        case "endpoint": {
          if (v.type === "stdin") return objects[id] = execution(v.id).stdin
          const options = {cursor:v.cursor}
          if (v.source) return objects[id] = byteSource(v.source)[v.type](options)
          const content = v.attachment === null ? execution(v.id).content
            : byteSource({type:"reply",id:v.id,attachment:v.attachment}).content
          return objects[id] = v.type === "content" ? content : content.reader(options)
        }
        case "source": return objects[id] = byteSource(v)
        case "reply": return objects[id] = new McpReply(v)
        case "image": {
          const image = images[v.image]
          const source = image.type === "inline" ? bytes.slice(image.offset, image.offset + image.length) : image
          return objects[id] = new ImageValue(source)
        }
        case "binary": {
          const buffer = bufferFor(v)
          if (v.type === "ArrayBuffer" || v.type === "SharedArrayBuffer") return objects[id] = buffer
          const View = views.find(C => C.name === v.type)
          return objects[id] = new View(buffer)
        }
        case "date": return objects[id] = new Date(v.value ?? NaN)
        case "url": return objects[id] = new URL(v.href)
        case "query": return objects[id] = new URLSearchParams(v.entries)
        case "headers": return objects[id] = new Headers(v.entries)
        case "regexp": {
          const pattern = objects[id] = new RegExp(v.source, v.flags)
          pattern.lastIndex = visit(v.lastIndex)
          return pattern
        }
        case "map": {
          const map = objects[id] = new Map()
          for (const [k,vv] of visit(v.entries)) map.set(k,vv)
          return map
        }
        case "set": {
          const set = objects[id] = new Set()
          for (const item of visit(v.values)) set.add(item)
          return set
        }
        case "error": {
          const C = errors.find(c => c.name === v.type)
          const error = objects[id] = C === AggregateError ? new C([]) : new C()
          for (const [key,field] of Object.entries(visit(v.fields)))
            Object.defineProperty(error,key,{value:field,writable:true,configurable:true,
              enumerable:!["name","message","cause","stack","errors"].includes(key)})
          return error
        }
        case "dictionary": Object.setPrototypeOf(v,null); break
      }
      for (const k of Object.keys(v)) {
        const item = visit(v[k])
        if (item === hole) delete v[k]
        else v[k] = item
      }
      return v
    }
    return visit(value)
  }
`;
