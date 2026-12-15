import type { CodemodeOutputItem, CodemodeResult } from "@earendil-works/pi-codemode";

// Apply one budget to console, text, return values and script errors together.
// Image payloads have a separate limit and are always kept or omitted whole.
export function render(result: CodemodeResult, maxChars = 40000) {
  const content: CodemodeOutputItem[] = [];
  let remaining = maxChars;
  let imageChars = 8 * 1024 * 1024;
  let omittedChars = 0;
  let omittedImages = 0;

  function append(text: string) {
    const n = Math.min(remaining, text.length);
    const part = text.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
    if (part) content.push({ type: "text", text: part });
    omittedChars += text.length - part.length;
    remaining -= n;
  }

  for (const item of result.output) {
    if (item.type === "text") append(item.text);
    else if (item.data.length <= imageChars) {
      content.push(item);
      imageChars -= item.data.length;
    } else omittedImages++;
  }
  if (!result.ok) append(result.error.message);
  else if (result.value !== undefined) {
    append(typeof result.value === "string" ? result.value : JSON.stringify(result.value));
  }
  return {
    ok: result.ok,
    ...(!result.ok && { errorKind: result.error.kind }),
    content,
    omittedChars,
    omittedImages,
  };
}
