---
status: accepted
date: 2026-12-18
---

# Use session history as agent memory

## Context and problem statement

An agent may need the exact wording of a user correction long after the conversation has outgrown the model's context. It may also continue the task in a different workspace after the original computations have ended. What should the agent be able to recover?

Hatchery's [The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) explores how agents can search their own event logs once they know what information they need.

## Considered options

- Keep only the current context and summaries. This bounds storage but loses details whose importance becomes clear later.
- Record a trace of all computations. This helps diagnose runtime behavior but exposes internal operations and data the agent never observed.
- Keep an ordered history of the agent's interactions. This preserves the original evidence for later queries while leaving runtime diagnostics to separate instrumentation.

## Decision outcome

A **session** is a persistent, append-only history of the agent's interactions. It can span directories, worktrees, repositories and machines. Its identity is independent of the working directory and the [execution supervisor](0004-give-each-agent-its-own-supervisor.md).

Record user input, model responses, tool calls and the observations and notifications delivered to the model. If a program counts lines in a Git log and returns only the count, history contains the submitted program and the count. The log itself enters history only if the model sees it. The same boundary applies to experiments that analyze session history.

Let the agent query the original history with read-only SQL. This lets it combine filters, follow relationships and aggregate events without a dedicated operation for each question. Applications can query the same records. The initial search scope includes all sessions in the store. Summarizing the model's context leaves the original events available for retrieval.

## Consequences

Forking creates a new session by replaying the selected history in a fresh environment with its own supervisor. Replay reconstructs the conversation. It never reruns tool calls or copies runtime or external state. The original session continues independently.

Session rewind is a non-goal. Removing an exchange could erase the agent's record of a change that still exists in a file, database or remote service. A particular environment may support snapshots and restoration independently of session history.

Retaining history costs storage and makes past interactions searchable across projects. A working directory provides no access boundary. Runtime traces collected for experiments need their own access and retention policies.
