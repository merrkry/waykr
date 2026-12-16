import { expect, it } from "vitest";
import { loadWasm, runVm, type Call, type Reply } from "./vm.js";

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
  const calls: Call[] = [];
  const output: string[] = [];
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
  ["return {", /SyntaxError/],
  ["throw new Error('guest failure')", /guest failure/],
  ["return new Promise(()=>{})", /no pending host calls/],
  ["return {x:Infinity}", /JSON/],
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
