import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Effect } from "effect";
import { json } from "#agent/execution/result.js";
import wpt from "../wpt.json" with { type: "json" };
import { runScenario, testRuntime } from "./setup.js";

const root = ".cache/wpt/" + wpt.revision;
const harness = await readFile(root + "/resources/testharness.js", "utf8");
const resources = Object.keys(wpt.resources).filter((path) => path.endsWith(".json"));
const data = await Promise.all(
  resources.map(
    async (path) =>
      [path.replace(/^url\//, ""), await readFile(root + "/" + path, "utf8")] as const,
  ),
);

await runScenario(
  Effect.gen(function* () {
    const runtime = yield* testRuntime();
    // Pin registration counts so missing resources and early completion fail CI.
    for (const [file, { count, skipped }] of Object.entries(wpt.suites)) {
      const script = yield* Effect.promise(() => readFile(root + "/" + file, "utf8"));
      const input = Object.fromEntries(data.filter(([path]) => script.includes(path)));
      const code = `
        globalThis.self = globalThis;
        ${harness}
        // Run all URL scheme variants in this VM. Only local JSON data is available.
        const subsetTestByKey = (key, register, ...args) => register(...args)
        const fetch = async path => ({ json: async () => JSON.parse(input[path]) })
        let skipped = 0
        const result = new Promise(resolve => add_completion_callback((tests, status) => {
          const failed = Object.create(null)
          for (const t of tests) {
            if (t.status !== t.PASS) failed[t.name] = t.status === t.FAIL ? t.message : t.status
          }
          resolve({ count: tests.length, skipped, status: status.status, message: status.message, failed: {...failed} })
        }))
        {
          // The guest has no Request or Response.
          const promise_test = (fn, name, ...args) => {
            if (name.startsWith("request.formData()") || name.startsWith("response.formData()")) skipped++
            else globalThis.promise_test(fn, name, ...args)
          };
          ${script}
        }
        return await result
      `;
      const id = yield* runtime.evaluate({ code, input });
      assert.deepEqual(
        yield* runtime.result(id),
        {
          status: "succeeded",
          value: json({
            count,
            skipped,
            status: 0,
            message: null,
            failed: {},
          }),
        },
        file,
      );
    }
    yield* runtime.shutdown;
  }),
);
