import { expect, it } from "vitest";
import { loadWasm, runVm } from "./vm.js";
import type { Call, Reply } from "./vm.js";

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
  ["return new Promise(()=>{})", /no pending host calls/],
  ["return {exitCode:7,signal:undefined}", /JSON.*\$\.signal.*undefined.*null/],
  ["return {rows:[{}, {x:Infinity}]}", /JSON.*\$\.rows\[1\]\.x.*Infinity/],
  ["return {'raw.data':new Uint8Array([42])}", /JSON.*\$\["raw\.data"\].*Uint8Array.*Array\.from/],
  ["return 1n", /[Bb]ig[Ii]nt/],
])("reports guest failure for %s", async (code, message) => {
  await expect(runVm(wasm, { code }, noCalls())).rejects.toThrow(message);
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
