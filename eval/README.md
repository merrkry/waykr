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
  --provider chatgpt --model gpt-6.1-terra --out results
mise run eval -- --grade results/releaseNotes.41.0.json
mise run eval -- --compare results --compare alternative
```

Use the Waykr sign-in for ChatGPT, `OPENCODE_API_KEY` for OpenCode Go or `OPENROUTER_API_KEY` for OpenRouter. To pin an OpenRouter chat completions model to one upstream without fallback, pass `--upstream SLUG`. Use `--effort max` for models that support it.

Runs create a private directory under the Waykr data directory in `eval/` unless you supply a new directory with `--out`. Each attempt writes `<task>.<seed>.<iteration>/history.db` on the host. The database retains the conversation, including tool calls and results, run and request metadata, and best-effort execution, retry and cache diagnostics. Keep these files private. The runner prints the directory to stderr and each database path in the JSON Lines output.

`requests.error_message` retains provider errors even when a later retry succeeds. These messages can contain sensitive data. Join `requests` and `diagnostics` on `run_id` and `request_index` to see the retry delay alongside the error.

The adjacent JSON files include replies and grading evidence. Add `--trace` to include scripts, tool output and job previews in JSON as well. Compare matched inputs, models and limits. [Grading](contract.ts) checks answers and observed effects. [Efficiency metrics](report.ts) are separate.

The release tasks vary when the CI request arrives, whether the tracker succeeds and what survives until the next question. `releaseExpired` releases completed programs before the follow-up and leaves independent MCP replies available. The preview check looks for designated owner names in earlier tool output. It cannot detect every encoding or prove how the answer was computed.

[Trial summaries](report.ts) separate answer, ordering and side-effect checks. The paired comparison includes both outcomes for every matched input, even when both attempts fail.

- `byTurn` counts jobs still running at each reply. A repeat is a valid MCP call with a method and arguments already seen in the trial. Count it in the turn that repeats it. File reads and invalid requests are separate.
- `readBytes` counts successful QuickJS results, publications, MCP replies and attachments read by new programs from jobs present at the previous reply. It excludes MCP handles. Reads can include repeated bytes. Neither a read nor a correct answer without another query proves the answer used a prior computation.
- `reactions` measures the time from user input to the end of active observations, the first requested service call and the reply. `overlap` is null when there is no comparable in-flight dependency.
- `deliveries` measures time from job completion to the host reading its result for a waiting program. The program itself may resume later.
- `inputBytes` counts serialized messages for each provider invocation, including repeated context. Invocations without reported usage still count as requests. The comparison also shows pairs that passed on both sides with complete usage.
