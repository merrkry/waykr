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

Keep run diagnostics separate from the conversation. A client can associate timing, usage, retries and the reason a run ended with a range of session events. Forking the conversation copies the agent's observations. The original run's diagnostics stay with the original session.

Record changes to [model context](0006-assemble-and-reuse-model-context.md) in the same sequence. A summary becomes part of history when the harness uses it. The user can still ask for the original wording, and the agent can look it up by session and sequence number.

Let the agent query the original history with read-only SQL. This lets it combine filters, follow relationships and aggregate events without a dedicated operation for each question. Applications can query the same records. The initial search scope includes all sessions in the store.

A **fork** creates an independent session with the full history through the end of a completed agent turn. The agent may make several inferences and use several batches of tools before it finishes a turn. Only the final reply marks a fork point. The harness rejects a cutoff inside a turn or at an interrupted turn. Later events in the source stay out of the fork.

For example, the harness can reconstruct the context at the cutoff and append a notice identifying the source session and cutoff. Appending the notice preserves the shared prefix for prompt cache reuse. The harness can also supply a summary or just a reference the agent can use to search the inherited history.

## Consequences

A fork starts with its own supervisor. It copies neither running work nor files. The chosen environment may still expose the same files, possibly with newer contents. Replaying history never reruns tool calls.

Session rewind is a non-goal. Removing an exchange could erase the agent's record of a change that still exists in a file, database or remote service. A particular environment may support snapshots and restoration independently of session history.

Retaining history costs storage and makes past interactions searchable across projects. A working directory provides no access boundary. Runtime traces collected for experiments need their own access and retention policies.
