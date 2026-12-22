import { zstdDecompressSync } from "node:zlib";
import { QuickJS } from "quickjs-wasi";
import { expect, it } from "vitest";
import { ExecutionReference, loadWasm, openVm } from "./vm.js";
import type { Call, ParkedVm, Program, Reply, VmHost, VmValue, WasmModules } from "./vm.js";

interface Bridge extends VmHost {
  names: Array<string>;
  replies: AsyncIterator<Reply>;
}

function startVm(wasm: WasmModules, program: Program, names: Array<string>, host: VmHost) {
  return openVm(wasm, { program, names }, host);
}

function restoreVm(wasm: WasmModules, parked: ParkedVm, host: VmHost) {
  return openVm(wasm, { parked }, host);
}

async function runVm(wasm: WasmModules, program: Program, host: Bridge): Promise<VmValue> {
  const session = await startVm(wasm, program, host.names, host);
  try {
    let outcome = await session.advance();
    while (outcome.status === "suspended") {
      const response = await host.replies.next();
      if (response.done) {
        throw new Error("Host disconnected");
      }
      outcome = await session.advance([response.value]);
    }
    if (outcome.status === "failed") {
      throw outcome.error;
    }
    return outcome.value;
  } finally {
    session.dispose();
  }
}

const wasm = await loadWasm();
const noCalls = () => ({
  names: [],
  call() {
    throw new Error("Unexpected call");
  },
  replies: {
    async next(): Promise<never> {
      throw new Error("Unexpected wait");
    },
  },
  output() {},
  interrupted: () => false,
});

it("preserves a partial UTF-8 character when a decoder is parked and restored", async () => {
  const calls: Array<Call> = [];
  const host = { ...noCalls(), call: (request: Call) => calls.push(request) };
  const code = `
    const decoder = new TextDecoder("utf-8", { fatal: true })
    const first = decoder.decode(Uint8Array.of(65, 0xf0, 0x9f), { stream: true })
    const { data } = await more()
    return [first, decoder.decode(data), decoder.decode()]
  `;
  const session = await startVm(wasm, { code }, ["more"], host);
  expect(await session.advance()).toEqual({ status: "suspended" });
  const restored = await restoreVm(wasm, session.park(), host);
  const reply = { id: calls[0]!.id, value: null, bytes: Uint8Array.of(0xa6, 0x8b, 66) };
  expect(await restored.advance([reply])).toEqual({ status: "completed", value: ["A", "🦋B", ""] });
});

it("replaces malformed UTF-8 by default and rejects it in fatal mode, including on flush", async () => {
  const code = `
    const invalid = Uint8Array.of(0xff)
    const strict = new TextDecoder("utf8", { fatal: true })
    const errors = []
    try { strict.decode(invalid) } catch (e) { errors.push(e.name) }
    strict.decode(Uint8Array.of(0xc9), { stream: true })
    try { strict.decode() } catch (e) { errors.push(e.name) }
    return [new TextDecoder().decode(invalid), ...errors]
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual(["�", "TypeError", "TypeError"]);
});

it("keeps URL and searchParams linked in both directions across a parked VM", async () => {
  const calls: Array<Call> = [];
  const host = { ...noCalls(), call: (request: Call) => calls.push(request) };
  const code = `
    const url = new URL("/a?z=1&z=2#top", "https://example.org")
    const params = url.searchParams
    const result = [params instanceof URLSearchParams, params.getAll("z")]
    params.append("a", "中 +")
    params.sort()
    result.push(url.href)
    await resume()
    url.search = "?a=3&a=4"
    result.push(params === url.searchParams, [...params])
    url.href = "https://example.net/b??q=x+y#end"
    result.push(params === url.searchParams, params.get("?q"))
    params.set("?q", "é")
    result.push(url.search)
    params.delete("?q")
    result.push(url.href)
    return result
  `;
  const session = await startVm(wasm, { code }, ["resume"], host);
  expect(await session.advance()).toEqual({ status: "suspended" });
  const restored = await restoreVm(wasm, session.park(), host);
  expect(await restored.advance([{ id: calls[0]!.id, value: null }])).toEqual({
    status: "completed",
    value: [
      true,
      ["1", "2"],
      "https://example.org/a?a=%E4%B8%AD+%2B&z=1&z=2#top",
      true,
      [
        ["a", "3"],
        ["a", "4"],
      ],
      true,
      "x y",
      "?%3Fq=%C3%A9",
      "https://example.net/b#end",
    ],
  });
});

it("constructs independent query lists from records, iterables and other params", async () => {
  const code = `
    const source = new URLSearchParams([["a", 1], ["b", "two words"], ["a", "+"]])
    const copy = new URLSearchParams(source)
    const row = copy.entries().next().value
    row[1] = "changed"
    source.set("a", "new")
    const record = new URLSearchParams({a: "中", b: null})
    const iterable = new URLSearchParams(new Map([["x", "y"]]))
    copy.delete("a", "1")
    return [String(source), String(copy), copy.size, copy.has("a", "+"), copy.has("a", "1"),
      String(record), String(iterable), copy.get("missing")]
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([
    "a=new&b=two+words",
    "b=two+words&a=%2B",
    2,
    true,
    false,
    "a=%E4%B8%AD&b=null",
    "x=y",
    null,
  ]);
});

it("removes one query separator and preserves encoded bytes and empty keys", async () => {
  const code = `
    const url = new URL("https://example.org/??a=1&=b+c&v=%FF&nul=%00#frag")
    const standalone = new URLSearchParams(url.search)
    const entries = [...standalone]
    standalone.append("raw", "\\ud800")
    return [[...url.searchParams], entries, standalone.toString()]
  `;
  const pairs = [
    ["?a", "1"],
    ["", "b c"],
    ["v", "�"],
    ["nul", "\0"],
  ];
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([
    pairs,
    pairs,
    "%3Fa=1&=b+c&v=%EF%BF%BD&nul=%00&raw=%EF%BF%BD",
  ]);
});

it("keeps the query iterator position after exhaustion and early loop exit", async () => {
  const code = `
    const p = new URLSearchParams()
    const it = p.entries()
    const empty = it.next().done
    p.append("a", "1")
    p.append("b", "2")
    for (const pair of it) break
    return [empty, ...it]
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([true, ["b", "2"]]);
});

it("keeps live iterators and pending URL edits through park and restore", async () => {
  const code = `
    const url = new URL("https://example.org/?a=1&b=2")
    const p = url.searchParams
    const entries = p.entries()
    const keys = p.keys()
    const values = p.values()
    entries.next()
    keys.next()
    values.next()
    p.set("b", "3")
    await resume()
    const result = [entries.next().value, url.href]
    url.search = "c=1&d=3"
    result.push(keys.next().value)
    url.href = "https://example.net/?x=a&y=b"
    result.push(values.next().value, p === url.searchParams)
    const seen = []
    p.forEach((value, name, self) => {
      seen.push(value)
      if (name === "x") self.set("y", "updated")
    })
    return [...result, seen, url.search]
  `;
  const session = await startVm(wasm, { code }, ["resume"], { ...noCalls(), call() {} });
  expect(await session.advance()).toEqual({ status: "suspended" });
  const restored = await restoreVm(wasm, session.park(), noCalls());
  expect(await restored.advance([{ id: 1, value: null }])).toEqual({
    status: "completed",
    value: [
      ["b", "3"],
      "https://example.org/?a=1&b=3",
      "d",
      "b",
      true,
      ["a", "updated"],
      "?x=a&y=updated",
    ],
  });
});

it("normalizes relative URLs and preserves pending edits across field setters", async () => {
  const code = `
    const u = URL.parse("../a?#", "https://example.org/d/path")
    const before = [u.href, u.search, u.hash]
    u.searchParams.append("q", "a ~")
    u.hostname = "bücher.example"
    u.port = "8080"
    u.username = "user name"
    u.password = "pass"
    u.pathname = "文件"
    u.hash = "new fragment"
    const href = String(u)
    u.searchParams.append("unused", "1")
    u.search = ""
    return [before, u.origin, u.host, href, u.toJSON(), u.searchParams.size,
      URL.parse("bad"), URL.canParse("bad"), URL.canParse("/", u)]
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([
    ["https://example.org/a?#", "", ""],
    "https://xn--bcher-kva.example:8080",
    "xn--bcher-kva.example:8080",
    "https://user%20name:pass@xn--bcher-kva.example:8080/%E6%96%87%E4%BB%B6?q=a+%7E#new%20fragment",
    "https://user%20name:pass@xn--bcher-kva.example:8080/%E6%96%87%E4%BB%B6#new%20fragment",
    0,
    null,
    false,
    true,
  ]);
});

it("replaces an href even if percent encoding expanded the old URL past the input limit", async () => {
  const code = `
    const u = new URL("https://example.org/" + "中".repeat(120000))
    const params = u.searchParams
    u.href = "https://example.net/?x=1"
    return [u.href, params.get("x")]
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([
    "https://example.net/?x=1",
    "1",
  ]);
});

it("rejects invalid URLs and malformed pairs without changing the existing URL", async () => {
  const code = `
    const u = new URL("https://example.org/")
    u.searchParams.append("a", "1")
    const failures = [
      () => new URL("bad"),
      () => { u.href = "bad" },
      () => new URLSearchParams([["x"]]),
      () => new URLSearchParams([["x","y","z"]]),
      () => new URLSearchParams(["xy"]),
      () => u.searchParams.set("x"),
      () => u.searchParams.append("x", Symbol()),
    ].map(fn => { try { fn(); return null } catch (e) { return e.name } })
    const large = new URLSearchParams("a".repeat(1048577) + "=1")
    return [u.href, failures, large.size]
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([
    "https://example.org/?a=1",
    Array(7).fill("TypeError"),
    1,
  ]);
});

it("decodes WHATWG legacy encodings and validates TextEncoder/TextDecoder WebIDL contracts", async () => {
  const calls: Array<Call> = [];
  const host = { ...noCalls(), call: (request: Call) => calls.push(request) };
  const code = `
    const win = new TextDecoder("windows-1252").decode(Uint8Array.of(0x80, 0xe9))
    const gbk = new TextDecoder("gbk").decode(Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4))
    const sjis = new TextDecoder("shift_jis").decode(Uint8Array.of(0x82, 0xa0))
    const u16 = new TextDecoder("utf-16le").decode(Uint8Array.of(0xff, 0xfe, 0x41, 0x00))
    const bomStream = new TextDecoder("utf-8")
    const p1 = bomStream.decode(Uint8Array.of(0xef, 0xbb), { stream: true })
    await gate()
    const p2 = bomStream.decode(Uint8Array.of(0xbf, 0x4f, 0x4b))
    const errors = [
      () => new TextDecoder("replacement"),
      () => new TextDecoder("utf-8", 123),
      () => new TextDecoder().decode(null),
      () => TextDecoder.prototype.decode.call({}),
      () => TextEncoder.prototype.encode.call({}, "x"),
    ].map(fn => { try { fn(); return null } catch (e) { return e.name } })
    return [win, gbk, sjis, u16, p1 + p2, errors,
      Object.prototype.toString.call(new TextEncoder()),
      Object.prototype.toString.call(new TextDecoder())]
  `;
  const session = await startVm(wasm, { code }, ["gate"], host);
  expect(await session.advance()).toEqual({ status: "suspended" });
  const restored = await restoreVm(wasm, session.park(), host);
  expect(await restored.advance([{ id: calls[0]!.id, value: null }])).toEqual({
    status: "completed",
    value: [
      "€é",
      "中文",
      "あ",
      "A",
      "OK",
      ["RangeError", "TypeError", "TypeError", "TypeError", "TypeError"],
      "[object TextEncoder]",
      "[object TextDecoder]",
    ],
  });
});

it("supports full Headers init, ByteString validation and live iterators across restore", async () => {
  const calls: Array<Call> = [];
  const host = { ...noCalls(), call: (request: Call) => calls.push(request) };
  const code = `
    const fromMap = new Headers(new Map([["X-A", "1"], ["X-B", "2"]]))
    const fromGen = new Headers((function*(){ yield ["x-g", " ok "]; })())
    fromMap.append("Set-Cookie", "a=1")
    fromMap.append("Set-Cookie", "b=2")
    const it = fromMap.entries()
    const first = it.next().value
    fromMap.set("x-a", "updated")
    await gate()
    const rest = [...it]
    const errors = [
      () => new Headers(null),
      () => new Headers([["x-bad", "中文"]]),
      () => new Headers([["bad name", "1"]]),
      () => Headers.prototype.get.call({}, "x-a"),
    ].map(fn => { try { fn(); return null } catch (e) { return e.name } })
    return [first, rest, fromMap.getSetCookie(), fromGen.get("x-g"), errors,
      Object.prototype.toString.call(fromMap)]
  `;
  const session = await startVm(wasm, { code }, ["gate"], host);
  expect(await session.advance()).toEqual({ status: "suspended" });
  const restored = await restoreVm(wasm, session.park(), host);
  expect(await restored.advance([{ id: calls[0]!.id, value: null }])).toEqual({
    status: "completed",
    value: [
      ["set-cookie", "a=1"],
      [
        ["set-cookie", "b=2"],
        ["x-a", "updated"],
        ["x-b", "2"],
      ],
      ["a=1", "b=2"],
      "ok",
      ["TypeError", "TypeError", "TypeError", "TypeError"],
      "[object Headers]",
    ],
  });
});

it("implements structuredClone with transfer, shared buffers, cycles, Errors and DataCloneError", async () => {
  const code = `
    const ab = new ArrayBuffer(4)
    new Uint8Array(ab).set([1, 2, 3, 4])
    const [va, vb] = structuredClone([new Uint8Array(ab, 0, 2), new Uint8Array(ab, 2, 2)])
    const moved = structuredClone(ab, { transfer: [ab] })
    const sparse = []
    sparse[2] = 9
    sparse.length = 5
    const cs = structuredClone(sparse)
    const err = new TypeError("boom")
    err.cause = err
    const cerr = structuredClone(err)
    const dom = structuredClone(new DOMException("aborted", "AbortError"))
    const agg = structuredClone(new AggregateError([new Error("inner")], "many"))
    const boxed = structuredClone(new String("hi"))
    const blob = structuredClone(new Blob(["abc"], { type: "text/plain" }))
    const nonCloneable = [
      () => structuredClone(new WeakMap()),
      () => structuredClone(new Headers()),
      () => structuredClone(new URL("https://example.org")),
      () => structuredClone(ab),
    ].map(fn => { try { fn(); return null } catch (e) { return e.name } })
    return [
      va.buffer === vb.buffer,
      [...va, ...vb],
      ab.byteLength,
      [...new Uint8Array(moved)],
      [cs.length, 0 in cs, cs[2]],
      [cerr instanceof TypeError, cerr !== err, cerr.cause === cerr],
      [dom instanceof DOMException, dom.name, dom.message],
      [agg instanceof AggregateError, agg.errors.length, agg.errors[0].message],
      [boxed instanceof String, String(boxed)],
      [blob instanceof Blob, await blob.text(), blob.type],
      nonCloneable,
    ]
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([
    true,
    [1, 2, 3, 4],
    0,
    [1, 2, 3, 4],
    [5, false, 9],
    [true, true, true],
    [true, "AbortError", "aborted"],
    [true, 1, "inner"],
    [true, "hi"],
    [true, "abc", "text/plain"],
    ["DataCloneError", "DataCloneError", "DataCloneError", "DataCloneError"],
  ]);
});

it("provides Web Crypto, Blob/File, FormData and AbortController/EventTarget across restore", async () => {
  const calls: Array<Call> = [];
  const host = { ...noCalls(), call: (request: Call) => calls.push(request) };
  const code = `
    const rand = crypto.getRandomValues(new Uint8Array(16))
    const uuid = crypto.randomUUID()
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc")))
    const sha256Hex = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("")

    const hmacKey = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign", "verify"])
    const clonedKey = structuredClone(hmacKey)
    const msg = new TextEncoder().encode("payload")
    const sig = await crypto.subtle.sign("HMAC", hmacKey, msg)

    const aesKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"])
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, msg)

    const ac = new AbortController()
    const combined = AbortSignal.any([ac.signal])
    const events = []
    combined.addEventListener("abort", () => events.push(combined.reason))

    const fd = new FormData()
    fd.append("text", "hello")
    fd.append("file", new File(["data"], "a.txt", { type: "text/plain" }))

    await gate()

    const verified = await crypto.subtle.verify("HMAC", clonedKey, sig, msg)
    const pt = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ct))
    ac.abort("done")
    const f = fd.get("file")
    return [
      rand.length,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid),
      sha256Hex,
      verified,
      pt,
      combined.aborted,
      events,
      f instanceof File,
      f.name,
      await f.text(),
      new URLSearchParams(fd).get("text"),
    ]
  `;
  const session = await startVm(wasm, { code }, ["gate"], host);
  expect(await session.advance()).toEqual({ status: "suspended" });
  const restored = await restoreVm(wasm, session.park(), host);
  expect(await restored.advance([{ id: calls[0]!.id, value: null }])).toEqual({
    status: "completed",
    value: [
      16,
      true,
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      true,
      "payload",
      true,
      ["done"],
      true,
      "a.txt",
      "data",
      "hello",
    ],
  });
});

it("enforces memoryLimit for Rust extension allocations", async () => {
  const code = `new Blob(["x".repeat(4 * 1024 * 1024)]).size`;
  await expect(runVm(wasm, { code, memoryLimit: 2 * 1024 * 1024 }, noCalls())).rejects.toThrow(
    /memory/i,
  );
});

it("resumes a closure across out-of-order replies and a subsequent call", async () => {
  const calls: Array<Call> = [];
  const output: Array<string> = [];
  async function* replies(): AsyncGenerator<Reply> {
    expect(calls.map((c) => c.args)).toEqual([[7], [9]]);
    expect(output).toEqual(["start"]);
    yield { id: calls[1]!.id, value: { id: 9 } };
    yield { id: calls[0]!.id, value: { id: 7 } };
    expect(calls[2]).toMatchObject({ name: "lookup", args: [[7, 9]] });
    yield { id: calls[2]!.id, error: "unavailable" };
  }
  const value = await runVm(
    wasm,
    {
      input: { ids: [7, 9] },
      code: `
    const prefix = "caught"
    text("start")
    const rows = await Promise.all(input.ids.map(id=>lookup(id)))
    const ids = rows.map(x=>x.id)
    try { await lookup(ids) } catch (e) { text(prefix + " " + e.message) }
    return {ids}
  `,
    },
    {
      names: ["lookup"],
      call: (r) => calls.push(r),
      replies: replies(),
      output: (s) => output.push(s),
      interrupted: () => false,
    },
  );
  expect(value).toEqual({ ids: [7, 9] });
  expect(output).toEqual(["start", "caught unavailable"]);
});

it.each([
  ["throw new Error('guest failure')", /guest failure/],
  ["return {fn: () => {}}", /function.*\$\.fn/],
  ["return Object(Symbol())", /symbol.*\$/],
  ["return {entries:new Set().values()}", /Cannot return.*Iterator.*\$\.entries/],
  ["return [Symbol()]", /symbol.*\$\[0\]/],
  ["return {cache:new WeakMap()}", /Cannot return.*\$\.cache/],
  ["return new Promise(()=>{})", /no pending host calls/],
  ['return {rows:[{}, {"a.b":Promise.resolve(2)}]}', /Promise.*\$\.rows\[1\]\["a\.b"\].*await/i],
  ["text([new Promise(()=>{})])", /JSON.*\$\[0\].*Promise.*await/i],
])("reports guest failure for %s", async (code, message) => {
  await expect(runVm(wasm, { code }, noCalls())).rejects.toThrow(message);
});

it("reports promises in arguments before calling the host", async () => {
  const calls: Array<Call> = [];
  const code = 'await save("key", {data: Promise.resolve(7)})';
  await expect(
    runVm(wasm, { code }, { ...noCalls(), names: ["save"], call: (r) => calls.push(r) }),
  ).rejects.toThrow(/\$\[1\]\.data.*Promise.*await/i);
  expect(calls).toEqual([]);
});

it("awaits the top-level result and keeps JSON object serialization single-pass", async () => {
  const code = `
    let reads = 0
    const obj = {
      get label() { return ++reads },
      nested: {toJSON() { return "ok" }},
      [Symbol.toStringTag]: "Promise"
    }
    const custom = Object.create({kind:"record"})
    Object.defineProperty(custom, "next", {get() { return ++reads }, enumerable:true})
    return Promise.resolve([obj,custom])
  `;
  await expect(runVm(wasm, { code }, noCalls())).resolves.toEqual([
    { label: 1, nested: "ok" },
    { next: 2 },
  ]);
});

it("enforces the guest heap limit and keeps later heaps isolated", async () => {
  const code = "globalThis.shared=1; return new ArrayBuffer(8 * 1024 * 1024).byteLength";
  await expect(runVm(wasm, { code, memoryLimit: 2 * 1024 * 1024 }, noCalls())).rejects.toThrow(
    /memory/i,
  );
  await expect(runVm(wasm, { code: "return typeof shared" }, noCalls())).resolves.toBe("undefined");
});

it("interrupts CPU-bound guest code", async () => {
  let stop = false;
  await expect(
    runVm(
      wasm,
      { code: 'text("running"); while (true) {}' },
      {
        ...noCalls(),
        output: () => {
          stop = true;
        },
        interrupted: () => stop,
      },
    ),
  ).rejects.toThrow(/interrupt/i);
});

it("preserves the guest exception type", async () => {
  await expect(runVm(wasm, { code: "return {" }, noCalls())).rejects.toMatchObject({
    name: "SyntaxError",
  });
});

it.each([
  ["var input; return input.n", 11],
  [
    "const input = 5; return [input, arguments[0].n, typeof globalThis.input]",
    [5, 11, "undefined"],
  ],
  ['"use strict"; let input = 9; return [input, this === undefined]', [9, true]],
  ["const {n:input} = arguments[0]; return (() => input)()", 11],
  ["class input {} return input.name", "input"],
] as const)("keeps input local in %s", async (code, expected) => {
  await expect(runVm(wasm, { code, input: { n: 11 } }, noCalls())).resolves.toEqual(expected);
});

it("reports duplicate locals and never retries a script that has started", async () => {
  await expect(
    runVm(wasm, { code: "let input; const input = 1" }, noCalls()),
  ).rejects.toMatchObject({ name: "SyntaxError" });
  const output: Array<string> = [];
  for (const prefix of ["", "const input = 1;"]) {
    const code = prefix + 'text("once"); throw new SyntaxError("guest")';
    await expect(
      runVm(wasm, { code }, { ...noCalls(), output: (s) => output.push(s) }),
    ).rejects.toMatchObject({ name: "SyntaxError", message: "guest" });
  }
  expect(output).toEqual(["once", "once"]);
});

it("limits unresolved calls before dispatching more work", async () => {
  let dispatched = 0;
  const host = {
    ...noCalls(),
    names: ["block"],
    call: () => {
      dispatched++;
    },
  };
  const code = "return await Promise.all(Array.from({length: 65}, () => block()))";
  await expect(runVm(wasm, { code }, host)).rejects.toThrow(/Too many pending/);
  expect(dispatched).toBe(64);
});

it("bounds all pending argument data together and restores capacity after replies", async () => {
  const requests: Array<number> = [];
  async function* replies(): AsyncGenerator<Reply> {
    yield { id: requests[0]!, value: 1 };
    yield { id: requests[1]!, value: 2 };
  }
  const code = `
    const arg = "é".repeat(4 * 1024 * 1024)
    const first = lookup(arg)
    try { await lookup(arg) }
    catch(e) {
      if(!e.message.includes("Pending host arguments")) throw e
      return [await first,await lookup(arg)]
    }
    throw Error("arguments were not limited")
  `;
  await expect(
    runVm(
      wasm,
      { code },
      { ...noCalls(), names: ["lookup"], call: ({ id }) => requests.push(id), replies: replies() },
    ),
  ).resolves.toEqual([1, 2]);
  expect(requests).toHaveLength(2);
});

it("parks and restores suspended closures across multiple turns while preserving limits", async () => {
  const calls: Array<Call> = [];
  const outputs: Array<string> = [];
  let interrupted = false;
  const host = {
    call: (request: Call) => calls.push(request),
    output: (text: string) => outputs.push(text),
    interrupted: () => interrupted,
  };
  const code = `
    let total = input.seed
    for (let i = 0; i < 6; i++) {
      text("step-" + i)
      total += await add(i)
    }
    return new Uint8Array([total, input.seed])
  `;
  let session = await startVm(
    wasm,
    { code, input: { seed: 5 }, memoryLimit: 8 * 1024 * 1024 },
    ["add"],
    host,
  );
  let outcome = await session.advance();
  for (let i = 0; i < 6; i++) {
    expect(outcome).toEqual({ status: "suspended" });
    expect(calls[i]).toMatchObject({ name: "add", args: [i] });
    const parked = session.park();
    expect(parked.compressed).toBe(true);
    session = await restoreVm(wasm, parked, host);
    outcome = await session.advance([{ id: calls[i]!.id, value: i + 1 }]);
  }
  expect(outcome).toEqual({ status: "completed", value: Uint8Array.of(26, 5) });
  expect(outputs).toEqual(["step-0", "step-1", "step-2", "step-3", "step-4", "step-5"]);

  // The restored VM uses its current host for interrupts.
  calls.length = 0;
  let loopSession = await startVm(
    wasm,
    { code: "await go(); while (true) {}", memoryLimit: 4 * 1024 * 1024 },
    ["go"],
    host,
  );
  expect(await loopSession.advance()).toEqual({ status: "suspended" });
  const parkedLoop = loopSession.park();
  let ticks = 0;
  loopSession = await restoreVm(wasm, parkedLoop, {
    ...host,
    interrupted: () => ++ticks > 3,
  });
  const stopped = await loopSession.advance([{ id: calls[0]!.id, value: null }]);
  expect(stopped.status).toBe("failed");
  if (stopped.status === "failed") {
    expect(stopped.error.message).toMatch(/interrupt/i);
  }
  interrupted = false;

  // Pending host call argument budget survives parking and restores capacity on reply.
  calls.length = 0;
  let budgetSession = await startVm(
    wasm,
    {
      code: `
        const arg = "é".repeat(4 * 1024 * 1024)
        const first = lookup(arg)
        try { await lookup(arg) } catch {}
        await gate()
        try {
          await lookup(arg)
          return "should-not-fit"
        } catch (e) {
          if (!e.message.includes("Pending host arguments")) throw e
          return [await first, await lookup(arg)]
        }
      `,
    },
    ["lookup", "gate"],
    host,
  );
  expect(await budgetSession.advance()).toEqual({ status: "suspended" });
  expect(calls.map((c) => c.name)).toEqual(["lookup", "gate"]);
  const parkedBudget = budgetSession.park();
  budgetSession = await restoreVm(wasm, parkedBudget, host);
  // Resolving gate while the first 8 MiB lookup is still pending must keep rejecting a second one.
  expect(await budgetSession.advance([{ id: calls[1]!.id, value: null }])).toEqual({
    status: "suspended",
  });
  expect(calls).toHaveLength(2);
  // Resolving the first lookup frees the budget so the next lookup succeeds.
  expect(await budgetSession.advance([{ id: calls[0]!.id, value: 11 }])).toEqual({
    status: "suspended",
  });
  expect(calls).toHaveLength(3);
  const done = await budgetSession.advance([{ id: calls[2]!.id, value: 22 }]);
  expect(done).toEqual({ status: "completed", value: [11, 22] });

  // Bare execution handles survive restore when returned after suspension.
  calls.length = 0;
  let refSession = await startVm(
    wasm,
    { code: "await gate(); return execution(42)" },
    ["gate", "execution.cancel"],
    host,
  );
  expect(await refSession.advance()).toEqual({ status: "suspended" });
  refSession = await restoreVm(wasm, refSession.park(), host);
  const refDone = await refSession.advance([{ id: calls[0]!.id, value: null }]);
  expect(refDone).toEqual({ status: "completed", value: new ExecutionReference(42) });
});

it("enforces the original heap limit after a host reply restores a parked VM", async () => {
  const calls: Array<Call> = [];
  const host = { ...noCalls(), call: (request: Call) => calls.push(request) };
  const session = await openVm(
    wasm,
    {
      program: {
        code: "await gate(); return new ArrayBuffer(8 * 1024 * 1024).byteLength",
        memoryLimit: 2 * 1024 * 1024,
      },
      names: ["gate"],
    },
    host,
  );
  expect(await session.advance()).toEqual({ status: "suspended" });
  const restored = await openVm(wasm, { parked: session.park() }, host);
  const outcome = await restored.advance([{ id: calls[0]!.id, value: null }]);
  expect(outcome).toMatchObject({
    status: "failed",
    error: { message: expect.stringMatching(/memory/i) },
  });
});

it("drains after each delivered reply so race order, early exit, and heap reuse hold", async () => {
  const calls: Array<Call> = [];
  const outputs: Array<string> = [];
  const host = {
    call: (request: Call) => calls.push(request),
    output: (text: string) => outputs.push(text),
    interrupted: () => false,
  };

  // Early settlement must stop delivering subsequent queued replies.
  let session = await startVm(
    wasm,
    { code: 'const a = echo(1); echo(2).then(() => text("late")); return await a' },
    ["echo"],
    host,
  );
  expect(await session.advance()).toEqual({ status: "suspended" });
  expect(
    await session.advance([
      { id: calls[0]!.id, value: 1 },
      { id: calls[1]!.id, value: 2 },
    ]),
  ).toEqual({ status: "completed", value: 1 });
  expect(outputs).toEqual([]);

  // Draining per reply preserves Promise.race ordering across extra microtask hops.
  calls.length = 0;
  session = await startVm(
    wasm,
    { code: "const a = echo(1).then(x => x); const b = echo(2); return Promise.race([a, b])" },
    ["echo"],
    host,
  );
  expect(await session.advance()).toEqual({ status: "suspended" });
  expect(
    await session.advance([
      { id: calls[0]!.id, value: 1 },
      { id: calls[1]!.id, value: 2 },
    ]),
  ).toEqual({ status: "completed", value: 1 });

  // Draining per reply lets consumed binary buffers be collected before later replies allocate.
  calls.length = 0;
  session = await startVm(
    wasm,
    {
      code: "return Promise.all(Array.from({length: 5}, () => readBuf().then(x => x.data.length)))",
      memoryLimit: 2 * 1024 * 1024,
    },
    ["readBuf"],
    host,
  );
  expect(await session.advance()).toEqual({ status: "suspended" });
  const replies: Array<Reply> = calls.map((call) => ({
    id: call.id,
    value: {},
    bytes: new Uint8Array(700_000),
  }));
  expect(await session.advance(replies)).toEqual({
    status: "completed",
    value: [700_000, 700_000, 700_000, 700_000, 700_000],
  });
});

it("does not charge pending call capacity when host dispatch throws", async () => {
  const calls: Array<Call> = [];
  let failNext = true;
  const host = {
    call(request: Call) {
      if (failNext) {
        failNext = false;
        throw new RangeError("Serialization failed");
      }
      calls.push(request);
    },
    output() {},
    interrupted: () => false,
  };
  const session = await startVm(
    wasm,
    {
      code: `
        const big = "x".repeat(9 * 1024 * 1024)
        try { await go(big) } catch {}
        const all = [go(big), ...Array.from({ length: 63 }, () => go())]
        return (await Promise.all(all)).length
      `,
    },
    ["go"],
    host,
  );
  expect(await session.advance()).toEqual({ status: "suspended" });
  expect(calls).toHaveLength(64);
  const done = await session.advance(calls.map((c) => ({ id: c.id, value: 1 })));
  expect(done).toEqual({ status: "completed", value: 64 });
});

it("does not grow WASM heap allocations across repeated park and restore cycles or long output loops", async () => {
  async function heapProfile(parked: ParkedVm) {
    const memory = parked.compressed
      ? new Uint8Array(zstdDecompressSync(parked.snapshot.memory))
      : parked.snapshot.memory;
    using vm = await QuickJS.restore({ ...parked.snapshot, memory }, wasm);
    const exports = vm._getExports();
    const linearBytes = exports.memory.buffer.byteLength;
    let freeBoxes = 0;
    while (exports.memory.buffer.byteLength === linearBytes) {
      exports.wasm_malloc(16);
      freeBoxes++;
    }
    return {
      linearBytes,
      freeBoxes,
      allocated: vm.getAllocatedSize(),
    };
  }

  let callId = 0;
  const host = {
    call: (request: Call) => {
      callId = request.id;
    },
    output() {},
    interrupted: () => false,
  };

  // A long single-turn output loop (including caught host errors) must not
  // accumulate handles in WASM memory or on an enclosing handle scope.
  const quiet = await startVm(
    wasm,
    { code: "await go()", memoryLimit: 2 * 1024 * 1024 },
    ["go"],
    host,
  );
  expect(await quiet.advance()).toEqual({ status: "suspended" });
  const quietProfile = await heapProfile(quiet.park());

  const noisy = await startVm(
    wasm,
    {
      code: 'for (let i = 0; i < 100_000; i++) text(""); await go()',
      memoryLimit: 2 * 1024 * 1024,
    },
    ["go"],
    host,
  );
  expect(await noisy.advance()).toEqual({ status: "suspended" });
  const noisyProfile = await heapProfile(noisy.park());
  expect(noisyProfile.linearBytes).toBe(quietProfile.linearBytes);

  const errorLoop = await startVm(
    wasm,
    {
      code: 'for (let i = 0; i < 20_000; i++) { try { text("x") } catch {} } await go()',
      memoryLimit: 2 * 1024 * 1024,
    },
    ["go"],
    {
      ...host,
      output() {
        throw new RangeError("Output rejected");
      },
    },
  );
  expect(await errorLoop.advance()).toEqual({ status: "suspended" });
  const errorProfile = await heapProfile(errorLoop.park());
  expect(errorProfile.linearBytes).toBe(quietProfile.linearBytes);

  // Repeated park/restore cycles must not leak WASM C-heap handle boxes or QuickJS heap.
  let session = await startVm(
    wasm,
    { code: 'for (;;) { text("tick"); await go() }' },
    ["go"],
    host,
  );
  expect(await session.advance()).toEqual({ status: "suspended" });
  let after10: Awaited<ReturnType<typeof heapProfile>> | undefined;
  let after60: Awaited<ReturnType<typeof heapProfile>> | undefined;
  for (let i = 0; i <= 60; i++) {
    const parked = session.park();
    if (i === 10) {
      after10 = await heapProfile(parked);
    }
    if (i === 60) {
      after60 = await heapProfile(parked);
    }
    session = await restoreVm(wasm, parked, host);
    expect(await session.advance([{ id: callId, value: 1 }])).toEqual({ status: "suspended" });
  }
  session.dispose();
  expect(after60).toEqual(after10);
});
