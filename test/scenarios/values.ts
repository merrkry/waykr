import assert from "node:assert/strict";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { ResultTooLarge } from "#agent/execution/result.js";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const host = yield* testRuntime();
  const run = Effect.fnUntraced(function* (code: string, input: Schema.Json = null) {
    const result = yield* host.result(yield* host.evaluate({ code, input }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.value.type, "json");
    return result.value.value;
  });

  const published = yield* host.evaluate({
    code: String.raw`
    const job=await bash("printf hello")
    await job.result()
    const key={k:1}
    const data=new Uint8Array([99,255,42,98])
    const typed = new Int16Array([-1234, 321])
    const sparse = [,undefined,null]
    const map = new Map([[key, new Set([job,key])]])
    const error = new TypeError("bad input",{cause:map})
    error.code = 7
    const pattern = /a+/gi
    pattern.lastIndex = 3
    const value = {
      key,map,job,error,pattern,sparse,
      bytes:data.subarray(1,3), typed, buf:typed.buffer,view:new DataView(data.buffer,2,1),
      date:new Date(1000), invalid:new Date(NaN), url:new URL("https://example.org/a"),
      headers:new Headers({x:"hello"}), query:new URLSearchParams("a=b&a=c"),
      numbers:[NaN,-Infinity,Infinity,-0,9007199254740993n],
      obj:JSON.parse('{"__proto__":{"bad":true},"executionId":2,"type":"image","image":0}'),
      fake:{type:"Uint8Array",byteLength:1,offset:0},
      out:job.output, snap:await job.output.snapshot(),
      custom:{toJSON(key){return {key, value:3n}}}
    }
    value.cycle=value
    map.set(map,value)
    return value
  `,
  });
  const stored = yield* host.result(published);
  assert.equal(stored.status, "succeeded", JSON.stringify(stored));
  assert.equal(stored.value.type, "structured");
  assert.equal(stored.value.images.length, 0);
  assert.equal(stored.value.data.byteLength, 7);
  stored.value.data.fill(0);
  const verify = String.raw`
    const x = await execution(input).result()
    const {key,map,job,error,pattern,sparse,bytes,typed,buf,view,date,invalid,url,headers,query,numbers,obj,fake,out,snap,custom} = x
    const check = (ok, property) => { if (!ok) throw Error("Failed to restore " + property) }
    check(x === x.cycle && map instanceof Map && map.get(map) === x,"cycles")
    check(map.get(key) instanceof Set && map.get(key).has(job) && map.get(key).has(key),"object identity")
    check(error instanceof TypeError && error.cause === map && error.message === "bad input" && error.code === 7,"error")
    check(pattern instanceof RegExp && pattern.source === "a+" && pattern.flags === "gi" && pattern.lastIndex === 3,"regexp")
    check(!(0 in sparse) && 1 in sparse && sparse[1] === undefined && sparse[2] === null,"sparse array")
    check(bytes instanceof Uint8Array && String(bytes) === "255,42" && bytes.buffer.byteLength === 2,"subarray")
    check(typed instanceof Int16Array && String(typed) === "-1234,321" && buf instanceof ArrayBuffer &&
      typed.buffer === buf, "typed array")
    check(view instanceof DataView && view.byteLength === 1 && view.getUint8(0) === 42,"DataView")
    check(date instanceof Date && date.getTime() === 1000 && Number.isNaN(invalid.valueOf()),"dates")
    check(url instanceof URL && url.pathname === "/a" && headers.get("x") === "hello" &&
      String(query.getAll("a")) === "b,c","web types")
    check(Number.isNaN(numbers[0]) && numbers[1] === -Infinity && numbers[2] === Infinity &&
      Object.is(numbers[3],-0) && numbers[4]===9007199254740993n,"numbers")
    check(Object.hasOwn(obj,"__proto__") && obj.__proto__.bad && ({}).bad===undefined,"own __proto__")
    check(typeof obj.result === "undefined" && fake.type === "Uint8Array" && !(fake instanceof Uint8Array),"plain objects")
    check(await out.text() === "hello" && await snap.text() === "hello" && (await job.result()).exitCode === 0,"job and sources")
    check(custom.key === "custom" && custom.value === 3n,"toJSON")
    bytes[0]=0
    map.clear()
    return "ok"
  `;
  for (let i = 0; i < 2; i++) {
    assert.equal(yield* run(verify, published), "ok");
  }
  assert.deepEqual(
    yield* run(`
    const job=await spawn({runtime:"quickjs",code:"return new Uint16Array([0xffff,0x0101])"})
    const source=byteSource({type:"result", id:job.id})
    const pipe = await bash("wc -c",{stdin:source})
    const a=await source.reader().readExactly(4)
    return [await job.result() instanceof Uint16Array, [...a], Number(await pipe.output.text())]
  `),
    [true, [255, 255, 1, 1], 4],
  );

  assert.deepEqual(
    yield* run(`
    const job=await spawn({runtime:"quickjs",code:\`
      const shared=new SharedArrayBuffer(4)
      const words=new Uint16Array(shared)
      words[0]=42
      const data=new Uint8Array([0,5,8,7])
      const error=new TypeError("detail")
      error.name="BadInput"
      const re=/abc/g
      re.lastIndex=42n
      const empty=new ArrayBuffer(0)
      return {data,buffer:data.buffer,view:new DataView(data.buffer),slice:data.subarray(1,3),
        shared,words,empty,blank:new Uint8Array(empty),re,error,custom:{toJSON(){return {toJSON:123}}}}
    \`})
    const v=await job.result()
    v.data[1]=7
    return [v.buffer===v.data.buffer,v.view.buffer===v.buffer,v.view.getUint8(1),[...v.slice],
      v.slice.buffer.byteLength,v.shared instanceof SharedArrayBuffer,v.words.buffer===v.shared,
      v.words[0],v.blank.buffer===v.empty,v.re.lastIndex===42n,
      v.error instanceof TypeError,v.error.name,v.custom.toJSON]
  `),
    [true, true, 7, [5, 8], 2, true, true, 42, true, true, true, "BadInput", 123],
  );

  const fs = yield* FileSystem.FileSystem;
  const path = yield* fs.makeTempFileScoped();
  yield* fs.writeFileString(path, "line\n");
  assert.deepEqual(
    yield* run(
      String.raw`
    const child = await spawn({runtime:"quickjs",input, code:"return {saved:file(input),photo:image(file(input)),raw:image(new Uint8Array([1,2]))}"})
    const {value} = await child.outcome()
    return [await value.saved.reader().readLine(),await value.photo.source.text(),[...value.raw.source]]
  `,
      path,
    ),
    ["line\n", "line\n", [1, 2]],
  );

  // Persist positions, not prefetched bytes or the current reader's queue.
  const ports = yield* host.evaluate({
    code: String.raw`
    const p = await bash("printf 'first\\nsecond\\nthird\\n'")
    await p.result()
    const reader = p.output.reader()
    await reader.readLine()
    const lines = p.output.lines()
    await lines.next()
    const content = p.content.reader()
    await content.read({maxBytes:6})
    const fileReader = file(input).textReader()
    await fileReader.read({maxBytes:2})
    const echo = await connect(["cat"])
    return {reader,again:reader,lines,content,all:p.content,bytes:p.output.byteReader({cursor:13}),
      fileReader,stdin:echo.stdin,echo}
    `,
    input: path,
  });
  const portResult = yield* host.result(ports);
  assert.equal(portResult.status, "succeeded", JSON.stringify(portResult));
  assert.equal(portResult.value.type, "structured");
  assert.equal(portResult.value.data.length, 0);
  assert.deepEqual(
    yield* run(
      String.raw`
    const x=await execution(input).result()
    await x.stdin.end("ack")
    return [x.reader===x.again,x.reader.cursor,await x.reader.readLine(),await x.again.readLine(),
      (await x.lines.next()).value,(await x.bytes.read()).data[0],(await x.content.read()).parts[0].text,
      (await x.all.reader().read()).parts[0].text,(await x.fileReader.read()).data,await x.echo.stdout.text()]
  `,
      ports,
    ),
    [
      true,
      6,
      "second\n",
      "third\n",
      "second",
      116,
      "second\nthird\n",
      "first\nsecond\nthird\n",
      "ne\n",
      "ack",
    ],
  );
  assert.equal(
    yield* run("return (await execution(input).result()).reader.readLine()", ports),
    "second\n",
  );

  const pending = yield* host.evaluate({
    code: `
    const p = await connect("cat")
    const r = p.stdout.reader()
    r.readLine()
    return {port:r}
    `,
  });
  const busy = yield* host.result(pending);
  assert.equal(busy.status, "failed");
  assert.match(JSON.stringify(busy.error), /Pending I\/O.*\$\.port.*await/);
  const small = yield* testRuntime({ limits: { maxResultBytes: 512 } });
  const over = yield* small.evaluate({
    code: "return {a:new Uint8Array(240), b:new Uint8Array(240)}",
  });
  assert.ok((yield* Effect.flip(small.result(over))) instanceof ResultTooLarge);
  const nested = yield* host.evaluate({ code: "return {page:[{body:Promise.resolve(2)}]}" });
  const failed = yield* host.result(nested);
  assert.equal(failed.status, "failed");
  assert.match(JSON.stringify(failed.error), /Promise.*\$\.page\[0\]\.body.*await/);
});
await runScenario(scenario);
