import { scriptedExec } from "./reattach.js";

// Preloaded by the offline CLI scenarios. Exercise the real provider encoder and
// parser without sending the workspace or a credential over the network.
globalThis.fetch = async (_, init) => {
  const request = String(init?.body);
  if (request.includes("// reattach-test")) {
    return scriptedExec(request);
  }
  if (request.includes("block-here") && !request.includes("continue-here")) {
    return new Promise<Response>((_, reject) => {
      init?.signal?.throwIfAborted();
      init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
  }
  if (request.includes("fail-here")) {
    return Response.json({ error: { message: "private diagnostic" } }, { status: 400 });
  }
  const text = request.includes("local-instructions") ? "found" : "missing";
  const item = {
    type: "message",
    id: "msg_0001",
    role: "assistant",
    content: [{ type: "output_text", text }],
  };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed" } },
  ];
  return new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};
