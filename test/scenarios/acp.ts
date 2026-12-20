import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connect, cwd, first, restart, runtime } from "./acp-contract.js";

await restart(await first(), "--standalone");
{
  const alternate = join(cwd, "alternate.jsonc");
  await writeFile(
    alternate,
    JSON.stringify({
      version: 1,
      model: { provider: "openai", id: "gpt-5.2" },
      auth: { type: "chatgpt" },
    }),
  );
  await using peer = await connect("--config", alternate, "--data-dir", join(cwd, "other"));
  assert.deepEqual((await peer.agent.request("session/list", {})).sessions, []);
  await assert.rejects(peer.agent.request("session/new", { cwd }), { code: -32_000 });
}
console.log(runtime);
