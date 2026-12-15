---
status: accepted
date: 2026-12-15
---

# Use one async layer for external operations

## Context and problem statement

In a partial clone, `git log -p` can trigger a large download. The user may want to change course while Git is still running. Even if the host can accept input, the agent cannot act on it while the script waits for Git.

When a routine call stalls, how can the agent regain control without killing useful work or writing special handling for every call?

## Considered options

- [Freehand](https://microsoft.github.io/FreeHand/) gives the model Bash and lets it choose command timeouts. The model can use shell job control and files to manage work it expects to outlast a call.
- Codex handles waiting at two levels. `exec_command` can return while a process is running. The JavaScript cell that called it can also yield to the model and continue running.
- Waykr can extend the behavior of `exec_command` to every external operation and keep the orchestration script within a single round of the agent loop.

## Decision outcome

Use one async layer for shell commands, interpreters, and Model Context Protocol (MCP) calls. The session owns each operation, so it can outlive the call that starts it. That call waits briefly. If the operation finishes within the wait budget, the script gets the result directly. Otherwise it gets a reference it can use to check progress or retrieve the result later.

In a round that calls tools, the agent loop runs one [Codemode](0001-build-a-headless-agent-on-pi.md) script. The round ends when the script returns. Only external operations can continue running across rounds. Waykr has no separate mechanism for a script to yield to the model and resume later.

For the model, orchestration becomes concurrent programming in JavaScript. It can start independent work, combine available results, and decide what depends on a pending operation. Waykr's job is to design the concurrency primitives that make this code straightforward to write.

## Consequences

Every tool must go through this layer. A tool that waits indefinitely for its final result would stall the whole round. Since local variables disappear when the script ends, the model needs access to any intermediate results required in later rounds.
