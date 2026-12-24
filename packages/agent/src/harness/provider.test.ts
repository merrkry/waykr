import { createModels, fauxAssistantMessage as reply, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it } from "@effect/vitest";
import { vi } from "vitest";
import { openLocalHost } from "../host.js";
import { builtInModels } from "../providers.js";

const model = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1017" };

it("accounts for each HTTP attempt and stops after three transient retries", async ({
  onTestFinished,
}) => {
  const delays: Array<number> = [];
  const scheduled = Promise.withResolvers<void>();
  await using host = await openLocalHost(
    {
      onDiagnostic(record) {
        if (record.type === "inference_retry") {
          delays.push(record.delayMs);
          scheduled.resolve();
        }
      },
    },
    builtInModels(),
  );
  let calls = 0;
  await using agent = await host.createSession({
    model,
    inference: {
      apiKey: "sk-test",
      async fetch() {
        calls++;
        return Response.json({ error: { message: "overloaded" } }, { status: 503 });
      },
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const result = agent.run("try");
  await scheduled.promise;
  await vi.advanceTimersByTimeAsync(7000);
  expect(await result).toMatchObject({ reason: "provider_error", requests: 4, retries: 3 });
  expect(calls).toBe(4);
  expect(delays).toEqual([1000, 2000, 4000]);
});

it.each([
  [401, "Provider returned error: invalid credentials"],
  [402, "Provider returned error: insufficient credit"],
  [403, "Provider returned error: access denied"],
  [429, "insufficient_quota"],
] as const)("stops on HTTP %i with a permanent error", async (status, message) => {
  await using host = await openLocalHost({}, builtInModels());
  await using agent = await host.createSession({
    model,
    inference: {
      apiKey: "sk-test",
      async fetch() {
        return Response.json({ error: { message } }, { status });
      },
    },
  });
  const result = await agent.run("try");
  expect(result).toMatchObject({ reason: "provider_error", requests: 1, retries: 0 });
  expect(await agent.getRequests(result.runId)).toMatchObject([
    { httpResponses: 1, lastHttpStatus: status },
  ]);
});

it("gives the compacted request three fresh transient retries", async ({ onTestFinished }) => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  await using host = await openLocalHost({}, models);
  await using agent = await host.createSession({ model: faux.getModel() });
  const busy = reply([], { stopReason: "error", errorMessage: "overloaded" });
  faux.setResponses([
    reply("original"),
    busy,
    reply([], { stopReason: "error", errorMessage: "prompt is too long" }),
    reply("summary"),
    busy,
    busy,
    busy,
    reply("recovered"),
  ]);
  await agent.run("start");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const pending = agent.run("continue");
  await vi.advanceTimersByTimeAsync(10_000);
  const result = await pending;
  expect(result).toMatchObject({
    reason: "completed",
    text: "recovered",
    requests: 7,
    retries: 5,
    compactions: 1,
  });
  const requests = await agent.getRequests(result.runId);
  const conversation = requests.filter((request) => request.purpose === "conversation");
  expect(conversation.map(({ attempt }) => attempt)).toEqual([1, 2, 3, 4, 5, 6]);
});
