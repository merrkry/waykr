import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Deferred, Effect, FileSystem, Schedule } from "effect";
import { makeLocalEnvironment } from "../../src/environment.js";
import { makeHarness } from "../../src/harness/agent.js";
import { json } from "../../src/execution/result.js";
import { platform } from "../../src/platform.js";
import { makeRuntime } from "../../src/runtime.js";

const joinCode = `
  const reply = await mcp.tracker["list-issues"]({})
  if (reply.isError) throw Error("Issue lookup failed")
  const issues = (await reply.json()).structuredContent.issues
  const p = await spawn({
    runtime: "process",
    executable: "python3",
    args: ["correlate.py"],
    cwd: input,
    stdin: JSON.stringify(issues)
  })
  const {exitCode} = await p.result()
  const diagnostics = await p.stderr.text()
  if (exitCode !== 0) throw Error(diagnostics)
  text(diagnostics)
  return p.stdout.json()
`;
const filterCode = `
  const pending = execution(input).result()
  await waiting()
  const matches = await pending
  return matches.filter(issue => issue.id !== 7)
`;

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* fs.copyFile("test/scenarios/correlate.py", dir + "/correlate.py");
  const git = (...args: Array<string>) =>
    execFileSync("git", args, {
      cwd: dir,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "--template=");
  for (const id of [7, 9]) {
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      `Fix #${id}`,
    );
  }

  const first = { id: 7, title: "First" };
  const second = { id: 9, title: "修复" };
  const unrelated = { id: 11, title: "No commit" };
  for (const { issues, expected, filtered } of [
    { issues: [first, unrelated, second], expected: [first, second], filtered: [second] },
    { issues: [unrelated], expected: [], filtered: [] },
  ]) {
    const faux = fauxProvider({ models: [{ id: "join" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const serverDir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(serverDir + "/issues.json", JSON.stringify(issues));
    const { runtime } = yield* makeHarness({
      model: faux.getModel(),
      models,
      environment: yield* makeLocalEnvironment(dir),
      mcpServers: {
        tracker: {
          transport: "stdio",
          executable: "node",
          args: [fileURLToPath(new URL("./mcp-server.js", import.meta.url))],
          env: { WAYKR_SERVER: "join" },
          cwd: serverDir,
        },
      },
    });
    const join = yield* runtime.evaluate({ code: joinCode, input: dir });
    const log = fs.readFileString(serverDir + "/join.log");
    yield* log.pipe(
      Effect.orElseSucceed(() => ""),
      Effect.repeat({ until: (text) => text.includes("tools/call"), schedule: Schedule.spaced(5) }),
      Effect.timeout(4000),
    );
    assert.equal((yield* runtime.observe(join, { waitMs: 5 })).status, "running");
    const filter = { code: filterCode, input: join };
    const reading = yield* Deferred.make<void>();
    const signals = { waiting: () => Effect.as(Deferred.succeed(reading, undefined), null) };
    const early = yield* runtime.evaluate(filter, signals);
    yield* Deferred.await(reading);
    yield* fs.writeFileString(serverDir + "/release", "");
    assert.deepEqual(yield* runtime.result(join), { status: "succeeded", value: json(expected) });
    const late = yield* runtime.evaluate(filter, signals);
    for (const id of [early, late]) {
      assert.deepEqual(yield* runtime.result(id), {
        status: "succeeded",
        value: json(filtered),
      });
    }
    assert.deepEqual((yield* runtime.content(join, 0)).parts, [
      { type: "text", text: `matched ${expected.length} issues\n` },
    ]);
    assert.equal((yield* log).split("tools/call").length - 1, 1);
    const processes = (yield* runtime.list()).filter((x) => x.kind === "process");
    assert.deepEqual(
      processes.map((x) => x.label),
      ["python3"],
    );
  }

  const small = yield* makeRuntime({ limits: { historyBytes: 64 } });
  const gap = yield* small.evaluate({
    code: `
    const p = await spawn({runtime:"process", executable:"python3", args:["-c","print(' ' * 128 + '[]')"]})
    await p.result()
    return p.stdout.json().catch(e => e.name)
  `,
  });
  assert.deepEqual(yield* small.result(gap), { status: "succeeded", value: json("OutputExpired") });
  const runtime = yield* makeRuntime();
  for (const [output, code, expected] of [
    ["invalid", 0, "SyntaxError"],
    ['{"id":', 0, "SyntaxError"],
    ["[]", 7, []],
  ] as const) {
    const id = yield* runtime.evaluate({
      input: { output, code, dir },
      code: `
        const p = await spawn({
          runtime: "process", executable: "python3", cwd: input.dir,
          args: ["-c", "import sys; print(sys.argv[1]); sys.exit(int(sys.argv[2]))", input.output, String(input.code)]
        })
        const status = await p.result()
        return [status, await p.stdout.json().catch(e => e.name), await p.stderr.text()]
      `,
    });
    assert.deepEqual(yield* runtime.result(id), {
      status: "succeeded",
      value: json([{ exitCode: code }, expected, ""]),
    });
  }
});
await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
