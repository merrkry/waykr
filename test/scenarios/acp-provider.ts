import { response } from "./response.js";
import { scriptedExec } from "./reattach.js";

let interrupted = false;

// Preloaded by the offline CLI scenarios. Exercise the real provider encoder and
// parser without sending the workspace or a credential over the network.
globalThis.fetch = async (_, init) => {
  const request = String(init?.body);
  if (request.includes("// reattach-test")) {
    return scriptedExec(request);
  }
  const blocked = request.includes("block-here") && !request.includes("continue-here");
  if (request.includes("fail-here")) {
    return Response.json({ error: { message: "private diagnostic" } }, { status: 400 });
  }
  const parse: (body: string) => {
    input: Array<{ role?: string; content?: Array<{ text: string }>; output?: string }>;
  } = JSON.parse;
  const { input } = parse(request);
  const last = input.at(-1);
  const prompt = last?.role === "user" ? last.content?.[0]?.text : undefined;
  if (prompt === "retry-tool" && interrupted) {
    return response("return 42");
  }
  const cut = prompt === "retry-tool" || prompt === "cancel-retry";
  if (prompt === "retry-tool") {
    interrupted = true;
  }
  const long = '// @exec: {"waitMs":60000}\n';
  if (prompt === "start build") {
    return response(
      long +
        `const p = await bash("echo started >> launches; until test -f release; do sleep 0.02; done; printf 37"); return Number(await p.output.text())`,
    );
  }
  if (prompt === "observe process") {
    return response(
      long +
        'return (await bash("printf ready; read line",{stdin:{type:"interactive"}})).observe()',
    );
  }
  if (prompt === "parallel") {
    return response([
      long +
        'text("watching");return (await bash("touch waiting; read line", {stdin:{type:"interactive"}})).result()',
      long +
        'await (await bash("until test -f waiting; do sleep 0.02; done")).result(); notify("peer ready"); return 1',
    ]);
  }
  if (prompt?.startsWith("reuse ")) {
    return response(
      long + "return (await execution(" + Number(prompt.slice(6)) + ").result()) + 5",
    );
  }
  const text =
    prompt === "change plan"
      ? (input.at(-2)?.output ?? "missing result")
      : prompt?.startsWith("Execution notices")
        ? JSON.stringify(input.slice(-3))
        : (last?.output ?? (request.includes("local-instructions") ? "found" : "missing"));
  const item = {
    type: "message",
    id: "msg_0001",
    role: "assistant",
    content: [{ type: "output_text", text }],
  };
  const events: Array<object> = [
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      delta: cut ? "provisional" : text,
    },
  ];
  if (!blocked && !cut) {
    const usage = prompt?.startsWith("private cache ")
      ? {
          input_tokens: 8192,
          input_tokens_details: { cached_tokens: prompt === "private cache warm" ? 7680 : 0 },
          output_tokens: 5,
        }
      : undefined;
    events.push(
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { status: "completed", usage } },
    );
  }
  const body = events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
  const headers = { "content-type": "text/event-stream" };
  if (!blocked) {
    return new Response(body, { headers });
  }
  // Deliver one delta so the client can observe generation before cancelling it.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      init?.signal?.throwIfAborted();
      controller.enqueue(new TextEncoder().encode(body));
      init?.signal?.addEventListener("abort", () => controller.error(new Error("cancelled")), {
        once: true,
      });
    },
  });
  return new Response(stream, { headers });
};
