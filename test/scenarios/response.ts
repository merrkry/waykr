export function response(input?: string) {
  const events: Array<object> = [];
  if (input) {
    const item = { type: "custom_tool_call", name: "exec", call_id: "call_1", id: "ctc_1" };
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
      { type: "response.custom_tool_call_input.delta", output_index: 0, delta: input.slice(0, 5) },
      { type: "response.custom_tool_call_input.delta", output_index: 0, delta: input.slice(5) },
      { type: "response.output_item.done", output_index: 0, item: { ...item, input } },
    );
  }
  events.push({ type: "response.completed", response: { status: "completed" } });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
