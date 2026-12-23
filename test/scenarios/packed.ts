import assert from "node:assert/strict";
import { openHost, SessionError } from "waykr";
import { SessionError as RemoteSessionError } from "waykr/client";
import { response } from "./response.js";

assert.equal(SessionError, RemoteSessionError);
await using host = await openHost();
const requests: Array<string> = [];
await using session = await host.createSession({
  model: { provider: "openai", id: "gpt-5.2" },
  inference: {
    apiKey: "test",
    fetch: async (_, init) => {
      requests.push(String(init?.body));
      return response(
        requests.length === 1
          ? '// @exec: {"waitMs":5000}\nreturn (await history.query("SELECT 17 * 23 AS result"))[0].result'
          : undefined,
      );
    },
  },
});
const result = await session.run("Query history");
assert.equal(result.reason, "completed");
assert.equal(result.toolCalls, 1);
assert.equal(requests.length, 2);
const decode: (body: string) => { input: Array<{ type: string; output?: string }> } = JSON.parse;
const output = decode(requests[1]!).input.find(
  (item) => item.type === "custom_tool_call_output",
)?.output;
assert.ok(output?.includes('"value":391'), output);
