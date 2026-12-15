# Async execution

[ADR-0002](../adr/0002-use-one-async-layer-for-external-operations.md) puts async work in the session and keeps each script within one round. The following design questions are open.

## Initial wait budget

Reading the current Git branch should usually take one call. A short wait lets the script use the branch name immediately and return its answer to the model in the same round.

How much time should the first call spend waiting? Too little and the model has to poll for routine results. Too much and the user has to wait to redirect the agent when a command stalls.

Consider a script that checks twenty repositories. Sequential calls can spend the full allowance twenty times, while parallel calls can share the same interval. Should the round have a shared wait budget? If it runs out, can the script still start work and collect results that are already available?

The script's execution limit already bounds how long a user has to wait for the round to end. When the user sends a new instruction, Waykr can reduce the remaining I/O wait budget to zero. Calls still waiting on unfinished work can then return pending references immediately, leaving the operations running.

## Task state in long sessions

### What the model knows

A build may finish while the agent investigates another problem. Several rounds later, the model needs to connect the build to its purpose, check its status, and find its log. What should stay in the conversation, and what can the model look up in the session? The same information should be recoverable even if context compaction removes the original call.

### What the session keeps

Should a session limit the number of operations in flight? At capacity, how does the caller know whether a new operation was queued or rejected?

How long should completed results remain available? For a large build log, keeping a path to the file may suffice. The model needs to distinguish an expired result from an operation that never started, especially when repeating the operation has side effects.

## Data dependencies

A script builds several packages and runs tests as each build finishes. On the fast path, the model should be able to write that sequence once per package and collect the test results.

If one build is still pending when the script returns, the next round needs the completed test results, a reference to the pending build, and the name of the package that still needs testing. How can the API expose that partial progress without forcing the model to track every step by hand or rerun completed work?

Even a call that finished immediately can matter in a later round. Suppose a script fetches the latest test report for `main` to compare with local results. By the time the local tests finish, a newer report may have replaced the baseline. Should the first call return a reusable reference to its result? When would a stable run ID or a file be enough?
