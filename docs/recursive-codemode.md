# Recursive Codemode

A coding agent is matching Git commits to open issues. It has read the commits and is waiting for the issue tracker. Then the user asks the agent to leave out issues whose fixes have passed CI.

The agent already wrote the code to match commits to issues. Can it start the CI query now and use the matches as soon as they are ready, without having to reconstruct the first program?

## Recursively Composable Codemode

Suppose the first program runs as execution 42. The examples below use pseudocode to illustrate the execution model.

```js
const [issues, commits] = await Promise.all([github.listIssues(repo), git.log(repo)]);
return correlate(issues, commits);
```

Keeping the GitHub request alive would save the cost of repeating it. The program also needs the commits it has already read and the code that follows the `await`. Its runtime keeps this **continuation** alive when the agent stops waiting. As soon as the issues arrive, the program calls `correlate` without another model call.

The agent submits a second program to apply the new condition.

```js
const [matches, fixes] = await Promise.all([execution(42).result(), ci.listVerifiedFixes(repo)]);
const fixed = new Set(fixes.map((fix) => fix.issueId));
return matches.filter((match) => !fixed.has(match.issueId));
```

The same code works if 42 finished a minute ago or finishes a minute from now. The first program needed no advance knowledge of the filter. It only had to return its matches.

The filter gets its own ID. A third program can use that ID to count the remaining issues. It could also have launched the filter itself.

**A program that coordinates executions is itself an execution.** The same operations work at every level of composition, even when the programs start in different turns.

## The harness as execution supervisor

An **execution** is a computation with a stable identity within the [agent's supervisor](adr/0004-give-each-agent-its-own-supervisor.md). The supervisor manages its lifetime across turns. The execution backend determines what runs and how it runs.

**Start an execution** once. The supervisor assigns it an ID and asks the chosen backend to run it. A program can give a child a label so the agent can find it before the parent returns. The supervisor reserves the label while the launch is queued and keeps it until the execution record is released or evicted. Looking up the label gives a handle to that particular ID.

**Observe an execution** as often as needed. Each observation limits how long to wait and how much output to read. The harness can stop observing at any time while the execution continues.

Each child records the ID of the execution that started it. A script can find the direct children of execution 42 with `(await list()).filter(job => job.parentId === 42)`. Reading a result or passing a handle to another script leaves that relationship intact. A child keeps its creator's ID even after the creator's record expires.

When space permits, the harness shows a sample of running children and references to retained MCP replies alongside a script's output. A later script can act on a process or read a reply even if the first script has yet to return.

**Control an execution** through the operations its backend supports. The harness can supply input, route output to another execution or request cancellation.

The host reserves one slot so a short script can inspect or cancel work even when normal slots are full. The script has the same API as any other script. Its children still need normal slots. If the script times out, its queued launches are cancelled and jobs that have started continue independently.

In the example, the harness can stop observing execution 42 to handle the new request. The filter can still wait for 42’s result. Once the matches and CI results arrive, the filter resumes without another round of inference.

## What an execution exposes

While an execution runs, **input** and **output** carry data. Each reader has its own cursor. A program can read a text header, consume the declared number of binary bytes and read the next header with the same reader. A timeout, decoding error or short exact read leaves the cursor in place. A saved cursor does not keep old output from expiring.

**Control signals** can change how the execution proceeds or ask it to stop. A program can send a final input chunk and close the pipe in one operation. Only the receiver can confirm that it processed the data.

A completed execution can deliver a **result** that other executions can reuse, even if it failed. Results can include structured data, binary values, images and handles to other executions. Parallel observations share a budget for text and images sent to the model. A later program can read the full stored result while it is retained. A reference to a file or another execution still depends on that source being available.

An execution can also have **external side effects**. If it writes a report and returns the path, the path is the result. The file belongs to the outside world and can change independently.
