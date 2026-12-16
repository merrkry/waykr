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

An **execution** is a computation with a stable identity in a session. The harness supervises executions on behalf of its clients. It lets clients submit work, list executions even if they lost the initial response, exchange data, request cancellation and retrieve retained outcomes. Each runtime holds the live state of the programs it runs.

The same execution supports two ways of waiting.

- An **observer** wants to know what has happened so far. It can limit the time it waits and the amount of output it reads. When the wait ends, it gets the execution ID, state and a position from which to continue reading.
- A **program** that depends on a result waits until it receives the published value or learns why the producer could not deliver it. The program can stay suspended across many observations.

Yielding ends one observation. The execution keeps running. A separate control request can affect the execution itself. For instance, a request to cancel may return while cleanup is still in progress.

The supervisor must be able to handle events and deadlines even if a program blocks. A user message can end an observation early. A CI event can unblock a program while the model is busy elsewhere.

The agent loop decides when a user message or an external event warrants another inference. Applications and tests can drive the supervisor directly without a model.

## What crosses the boundary

An execution exposes the channels its runtime supports. A process can accept bytes on stdin, emit bytes on stdout and stderr, and finish with an exit status. A JavaScript program can take structured inputs, publish progress as text or images and return a structured value. Other programs can use the published value. The producer's private variables stay in its runtime.

Output may be useful before a program finishes. Each reader has its own cursor. If a reader falls behind the retained history, it must learn where data is missing.

A successful execution publishes its result once. While retained, the result can be read repeatedly and in full, even if the model saw only a preview. A caller must be able to distinguish failure, cancellation, an expired result and an unknown ID.

Files, database rows and remote issues are external state. If a program returns a path, later readers get the same path. The file at that path may have changed.

## One language can coordinate several runtimes

A [QuickJS program](adr/0002-use-quickjs-for-orchestration.md) can fetch issues through a tool, launch a Python script with the issue data and publish the matches it reads back. Python can use local files and libraries without knowing how to find tools or manage executions. The programs need an agreement about how to exchange the matches. For instance, an exit code can report success while a JSON document on stdout carries the matching IDs.

## What the prototype supports

The [current prototype](../src/codemode/README.md) keeps commands alive across script calls. The design above extends that lifetime to the coordinating programs themselves.
