import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Task } from "../../eval/contract.js";
import { evaluate } from "../../eval/run.js";

export const script = (code: string) =>
  reply([fauxToolCall("exec", { code, waitMs: 2500 })], { stopReason: "toolUse" });
export function play(task: Task, ...responses: Array<ReturnType<typeof reply>>) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  return evaluate(task, { models, model: faux.getModel() }, { timeoutMs: 4000 });
}
