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

An **execution** is a computation with a stable identity within a session. The harness supervises its lifetime across turns. The execution backend determines what runs and how it runs.

**Initialize an execution** once. The supervisor assigns it an ID and starts it on the chosen backend. The backend keeps the computation alive as it waits for data.

**Observe an execution** as often as needed. An observation reports the current state and available output within its own time and output budgets. When the budget runs out or a user message arrives, the harness can stop waiting while the execution continues.

In the example, the harness can stop observing execution 42 to handle the new request. The filter can still wait for 42’s result. Once the matches and CI results arrive, the filter resumes without another round of inference.

## What an execution exposes

An execution can accept **input**, produce **output** as it runs and respond to **control signals** such as a cancellation request. The backend determines which of these interactions it supports.

A successful execution delivers a **result** that other executions can reuse. A short preview of the output leaves the full result intact.

An execution can also have **external side effects**. If it writes a report and returns the path, the path is the result. The file belongs to the outside world and can change independently.
