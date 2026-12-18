---
status: accepted
date: 2026-12-18
---

# Make context handoff explicit

## Context and problem statement

A model can usually read a text summary produced by another model. It may have no way to use an encrypted replacement produced by another provider. Meanwhile, a build started earlier may still be running. What should happen when the operator wants a different model to continue the task?

## Considered options

- Pin the session to its original provider. This rules out inexpensive switches even when the context is portable.
- Rebuild incompatible context from an earlier summary or the full history. A model change can then require several unexpected inferences and produce a different account of the task.
- Reuse compatible context and offer an explicit handoff otherwise. The operator chooses when to give up the current context, and the incoming agent has to recover details from history.

## Decision outcome

Assess **portability** against the target model and provider. Can the target continue from the current [model context](0006-compact-context-without-rewriting-history.md)? Which instructions and tool definitions can the harness change while doing so? A provider may accept a compacted conversation only if the harness preserves certain items exactly.

A compatible **model switch** keeps the agent and its working context. If the target cannot use that context, offer a **handoff**. The incoming agent starts a new conversation in the same session with fresh initial context and a brief notice. Record the handoff in history so reopening the session starts from this boundary.

The notice gives the session ID and last sequence number before the handoff, explains how to retrieve earlier constraints and decisions, and tells the agent whether it has control of the original supervisor.

| Operation | Session history | Model context | Execution supervisor |
| --- | --- | --- | --- |
| Compaction | Append the replacement | Use the compacted context | Keep |
| Compatible model switch | Continue the session | Reuse | Keep |
| Handoff | Continue the session | Start fresh with a history reference | Transfer exclusive control if available |
| [Fork](0005-use-session-history-as-agent-memory.md) | Copy history through the cutoff | Reconstruct at the cutoff and append a notice | Start a new one |

## Consequences

A handoff can preserve live work even when no part of the previous model context can be reused. Transfer [supervisor ownership](0004-give-each-agent-its-own-supervisor.md) between turns so only one agent directs that work. If the live supervisor is unavailable, the incoming agent starts with a new one and treats earlier execution references as historical.

A handoff avoids an automatic summary of the entire session. The incoming agent may miss an earlier instruction if it fails to look it up. Make that loss of context visible to the operator before proceeding.
