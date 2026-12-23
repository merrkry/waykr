import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { FauxResponseFactory, FauxResponseStep } from "@earendil-works/pi-ai";
import { Schema } from "effect";
import type { Task } from "../../eval/contract.js";
import { evaluate } from "../../eval/run.js";

export const script = (code: string) =>
  reply([fauxToolCall("exec", { code, waitMs: 2500 })], { stopReason: "toolUse" });
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ result: Schema.Struct({ value: Schema.Json }) })),
);

// Forward the actual result of a small program, without access to the expected answer.
export const answer: FauxResponseFactory = ({ messages }) => {
  const output = messages.findLast((m) => m.role === "toolResult");
  const block = output?.content.at(-1);
  if (block?.type !== "text") {
    throw Error("Expected an inline result");
  }
  return reply(JSON.stringify(decode(block.text).result.value));
};

export function scriptedProvider(...responses: Array<FauxResponseStep>) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  return { models, model: faux.getModel() };
}

export function play(task: Task, ...responses: Array<FauxResponseStep>) {
  return evaluate(task, scriptedProvider(...responses), { timeoutMs: 4000, trace: true });
}
