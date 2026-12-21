// quickjs-wasi provides the two native classes independently. Keep the link
// inside the guest so it survives parking without retaining any host state.
export const linkSearchParams = `
if (!("searchParams" in URL.prototype)) {
  const url = URL.prototype
  const Params = URLSearchParams
  const proto = Params.prototype
  const paramsByUrl = new WeakMap()
  const urlByParams = new WeakMap()
  const search = Object.getOwnPropertyDescriptor(url, "search")
  const { append, delete: remove, keys, toString } = proto

  function parseQuery(owner) {
    // The native constructor strips a second leading '?' from the first key.
    return new Params(search.get.call(owner).replace(/^\\?\\?/, "?%3F"))
  }

  Object.defineProperty(url, "searchParams", {
    configurable: true, enumerable: true,
    get() {
      let params = paramsByUrl.get(this)
      if (!params) {
        params = parseQuery(this)
        paramsByUrl.set(this, params)
        urlByParams.set(params, this)
      }
      return params
    }
  })

  // Keep the original object alive for callers holding a reference to it.
  // Use the unwrapped operations in both directions to avoid recursive updates.
  for (const key of ["search", "href"]) {
    const descriptor = Object.getOwnPropertyDescriptor(url, key)
    Object.defineProperty(url, key, {
      ...descriptor,
      set(value) {
        descriptor.set.call(this, value)
        const params = paramsByUrl.get(this)
        if (!params) return
        const fresh = parseQuery(this)
        for (const name of new Set(keys.call(params))) remove.call(params, name)
        for (const [k, v] of fresh) append.call(params, k, v)
      }
    })
  }

  for (const key of ["append", "set", "delete", "sort"]) {
    const mutate = proto[key]
    proto[key] = function (...args) {
      const result = mutate.apply(this, args)
      const owner = urlByParams.get(this)
      if (owner) search.set.call(owner, toString.call(this))
      return result
    }
  }
}
`;
