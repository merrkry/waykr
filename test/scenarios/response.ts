export function response(source?: string | Array<string>, namespace?: string) {
  const events: Array<object> = [];
  const calls = typeof source === "string" ? [source] : (source ?? []);
  for (const [index, input] of calls.entries()) {
    const item = {
      type: "custom_tool_call",
      name: "exec",
      namespace,
      call_id: "call_" + index,
      id: "ctc_" + index,
    };
    events.push(
      { type: "response.output_item.added", output_index: index, item: { ...item, input: "" } },
      {
        type: "response.custom_tool_call_input.delta",
        output_index: index,
        delta: input.slice(0, 5),
      },
      { type: "response.custom_tool_call_input.delta", output_index: index, delta: input.slice(5) },
      { type: "response.output_item.done", output_index: index, item: { ...item, input } },
    );
  }
  events.push({ type: "response.completed", response: { status: "completed" } });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

// Build the data in the VM so only the image part can carry the Base64 payload.
export const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
export const plot = `return {caption:"small " + (await (await lookup("plot")).status()).label, plot:image(new Uint8Array([${[...Buffer.from(pixel, "base64")]}]))}`;
