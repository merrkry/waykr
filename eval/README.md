# Recursive Codemode evaluations

The default `open` suite combines local MCP servers, workspace files and shell commands in [multi-turn tasks](open.ts). `--suite controlled` checks [individual API operations](controlled.ts) without a shell.

```sh
mise run eval -- --list
mise run eval -- --export --seed 41 > tasks.jsonl
```

Open runs need Linux user namespaces, Bubblewrap, util-linux and the Nix tools in [manifest.py](manifest.py). Generate the trusted launcher locally. Commands run offline with read-only `/work`, shared per-trial `/scratch` and private `/tmp`. The provider receives synthetic task data and tool output.

```sh
dir=$(mktemp -d)
python3 eval/manifest.py "$dir/launcher.json"
WAYKR_EVAL_SANDBOX="$dir/launcher.json" mise run eval -- --seed 41 \
  --provider chatgpt --model gpt-6.1-terra --trace --out results
mise run eval -- --grade results/releaseNotes.41.0.json
mise run eval -- --compare results --compare alternative
```

Use the Waykr sign-in for ChatGPT or `OPENCODE_API_KEY` for OpenCode Go. Use a new directory per run. Compare matched inputs, models and limits. [Grading](contract.ts) checks answers and observed effects. [Efficiency metrics](report.ts) are separate.

The release tasks vary when the CI request arrives, whether the tracker succeeds and what survives until the next question. `releaseExpired` releases completed programs before the follow-up and leaves independent MCP replies available. The preview check looks for designated owner names in earlier tool output. It cannot detect every encoding or prove how the answer was computed.

[Trial summaries](report.ts) separate answer, ordering and side-effect checks. The paired comparison includes both outcomes for every matched input, even when both attempts fail.

- `byTurn` counts repeated queries and jobs still running at each reply. Its `readBytes` counts data that new programs read from previous jobs, grouped by source. A read alone cannot establish that the answer used the data.
- `reactions` measures the time from user input to the end of active observations, the first requested service call and the reply. `overlap` is null when there is no comparable in-flight dependency.
- `deliveries` measures time from job completion to the host reading its result for a waiting program. The program itself may resume later.
- `inputBytes` counts serialized transcript bytes across model requests, including repeated context.
