---
status: accepted
date: 2026-12-18
---

# Assemble and reuse model context

## Context and problem statement

A long task can outgrow the model's context even when each tool response is small. Compacting the conversation can make it fit again, but another model may be unable to use the compacted form. How should the harness decide what to carry forward from [session history](0005-use-session-history-as-agent-memory.md)?

## Considered options

- Start fresh with a reference to earlier history whenever the context no longer fits or the model changes. This is cheap, but the agent may have no reason to search for a constraint it has never seen.
- Always rebuild context from the original exchanges. Reopening a long session or changing models can require several inferences and produce a different summary each time.
- Record how the harness compacted the conversation. Reuse that context when the target model supports it and offer an explicit handoff otherwise.

## Decision outcome

The harness assembles **model context** for each inference from two parts.

- **Initial context** supplies the system instructions, applicable project guidance, available skills and tool definitions. Keep this prefix stable between requests to allow prompt cache reuse.
- **Conversation** carries the exchanges needed to continue the task. A skill catalog belongs in the initial context. The contents of a skill the agent read during the task belong in the conversation.

### Compaction

**Compaction** reduces the working context by replacing earlier material with a shorter representation. Append the replacement and the range it covers to session history. The original events remain searchable and live executions continue under the same supervisor.

By default, replace an older prefix of the conversation with a plain text summary. Preserve the goal, constraints, decisions and unfinished work. Give the model the covered sequence range and tell it how to query the originals. Keep recent exchanges verbatim and keep each batch of tool calls together with its results. A later summary incorporates the previous summary and the exchanges newly covered.

When assembling the compacted context, the harness can reload guidance such as `AGENTS.md`, the skill catalog and tool definitions. Record what the harness supplies so a later reader can distinguish the instructions in effect at different points in the session.

To reconstruct context at a given point, use the latest replacement recorded by then for the current conversation. Suppose a turn ends at event 120 and the next turn adds a summary through event 90 at event 122. A fork at 120 does not inherit that summary. Reconstructing the context at 122 yields the initial context, the summary and the conversation from events 91 through 121, in that order.

### Portability and handoff

**Portability** depends on the target model and provider. A text summary usually transfers across models. A provider may instead return opaque state alongside retained messages. The provider adapter preserves the complete replacement in order and determines whether the target can reuse it and which parts of the initial context can change independently.

When the context is compatible, the same agent can switch models and continue. Otherwise, offer an explicit **handoff**. The incoming agent starts a new conversation in the same session with fresh initial context and a brief notice. Record the handoff so reopening the session respects that boundary.

The notice identifies the session and the last sequence number before the handoff, explains how to retrieve earlier constraints and decisions, and tells the agent whether it controls the original [supervisor](0004-give-each-agent-its-own-supervisor.md).

| Operation | Session history | Model context | Execution supervisor |
| --- | --- | --- | --- |
| Compaction | Append the replacement | Use the compacted context | Keep |
| Compatible model switch | Continue the session | Reuse | Keep |
| Handoff | Continue the session | Start fresh with a history reference | Transfer ownership if available, otherwise start a new one |
| [Fork](0005-use-session-history-as-agent-memory.md) | Inherit history through the cutoff | Choose how much history to include | Start a new one |

## Consequences

Summaries can omit details. Keeping every user message verbatim would let user input alone exhaust the window, so the agent retrieves exact wording from history when needed.

A handoff can preserve a running build even when the incoming model cannot reuse the conversation. Make the loss of context clear before the operator agrees to the handoff. The incoming agent may miss an earlier instruction if it fails to look it up.
