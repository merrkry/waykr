import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Agent, RunResult } from "waykr";

// The offline Responses provider turns a scripted prompt into one exec call,
// then echoes the observation so both host and socket tests can inspect it.
export function scriptedExec(request: string) {
  const parse: (text: string) => {
    input: Array<{ role?: string; content?: Array<{ text: string }>; output?: string }>;
  } = JSON.parse;
  const { input } = parse(request);
  const last = input.at(-1)!;
  const code = last.content?.[0]?.text;
  const item =
    last.role === "user" && code
      ? {
          type: "function_call",
          name: "exec",
          call_id: "call_" + input.length,
          id: "fc_" + input.length,
          arguments: JSON.stringify({ code }),
          status: "completed",
        }
      : {
          type: "message",
          id: "msg_" + input.length,
          role: "assistant",
          content: [{ type: "output_text", text: last.output }],
        };
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, arguments: "", content: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed" } },
  ];
  return new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

interface Session extends AsyncDisposable, Pick<Agent, "executions" | "cancelExecution"> {
  cwd: string;
  sessionId: string;
  run(input: string): Promise<RunResult>;
  close(): Promise<void>;
}

async function exec(agent: Session, code: string) {
  const result = await agent.run('// @exec: {"waitMs":3000}\n// reattach-test\n' + code);
  assert.equal(result.reason, "completed");
  const read: (text: string) => { id: number; result: { value: unknown } } = JSON.parse;
  return read(result.text.split("\n").at(-1)!);
}

export const limits = { resultBytes: 256 };

export async function reattach(
  owner: Session,
  detach: () => Promise<void>,
  attach: (id: string) => Promise<Session>,
  resume: (id: string) => Promise<Session>,
) {
  const marker = join(owner.cwd, "marker");
  await writeFile(marker, "old");
  const old = await exec(owner, 'return "x".repeat(252)');
  assert.equal(old.result.value, "x".repeat(252));
  const start = await exec(
    owner,
    `
    const p = await bash("echo started >> launches; printf ready; read line; printf finished", {label:"build",stdin:{type:"interactive"}})
    const reader = p.content.reader()
    const first = await reader.read()
    return [p.id, reader.cursor, first.parts[0].text, await file("marker").text()]
  `,
  );
  assert.ok(Array.isArray(start.result.value));
  const values: Array<unknown> = start.result.value;
  const [id, cursor, chunk, original] = values;
  assert.ok(typeof id === "number" && typeof cursor === "string");
  assert.deepEqual([chunk, original], ["ready", "old"]);
  const running = await owner.executions();
  assert.equal(running.length, 1);
  assert.equal(running[0]?.id, id);
  assert.equal(running[0]?.parentId, start.id);
  assert.equal(running[0]?.toolCallId, undefined);
  assert.equal(running[0]?.label, "build");
  assert.equal(running[0]?.foreground, false);
  assert.equal(new TextDecoder().decode(running[0]?.output), "ready");
  await detach();
  await writeFile(marker, "new");
  await using next = await attach(owner.sessionId);
  assert.deepEqual(await next.executions(), running);
  const after = await exec(
    next,
    `
    const p = await lookup("build")
    const status = (await p.status()).status
    const expired = await execution(${old.id}).result().catch(e=>e.name)
    await p.stdin.end("go\\n")
    await p.result()
    const page = await p.content.reader({cursor:${JSON.stringify(cursor)}}).read()
    return [status, expired, await file("marker").text(), page.parts.map(part=>part.text)]
  `,
  );
  assert.deepEqual(after.result.value, ["running", "ResultExpired", "new", ["finished"]]);
  const [finished] = await next.executions([id]);
  assert.equal(finished?.exitCode, 0);
  assert.equal(finished?.parentId, start.id);
  assert.equal(finished?.label, "build");
  assert.equal(new TextDecoder().decode(finished?.output), "readyfinished");
  assert.equal(await next.cancelExecution(id), false);
  const child = await exec(
    next,
    'return (await bash("read line",{stdin:{type:"interactive"}})).id',
  );
  const pending = child.result.value;
  assert.ok(typeof pending === "number");
  assert.equal(await next.cancelExecution(pending), true);
  const outcome = await exec(next, `return execution(${pending}).result().catch(e=>e.name)`);
  assert.equal(outcome.result.value, "ExecutionCancelled");
  await next.close();
  await using reopened = await resume(owner.sessionId);
  assert.deepEqual(await reopened.executions([id, pending]), []);
  assert.equal(await reopened.cancelExecution(pending), false);
  const fresh = await exec(
    reopened,
    `return Promise.all([${id},${old.id}].map(id=>execution(id).result().catch(e=>e.name)))`,
  );
  assert.deepEqual(fresh.result.value, ["UnknownExecution", "UnknownExecution"]);
  assert.equal(await readFile(join(owner.cwd, "launches"), "utf8"), "started\n");
}
