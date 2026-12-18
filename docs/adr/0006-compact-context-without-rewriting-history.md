---
status: accepted
date: 2026-12-18
---

# Compact model context without rewriting session history

## Context and problem statement

A long task can outgrow the model's context even when each tool response is small. A user correction from the first turn may still govern the task. How can the agent keep working within the context window and recover the original correction when it matters?

## Considered options

- Keep recent exchanges and a reference to earlier history. This is cheap, but the agent may have no reason to search for a constraint it has never seen.
- Keep every user message alongside a summary. This preserves exact wording, but user input alone can exhaust the window.
- Summarize older exchanges and keep recent ones verbatim. This costs an extra inference and can lose detail. The agent can use references in the summary to check the original evidence.

## Decision outcome

The harness assembles **model context** for each inference from two parts.

- **Initial context** supplies the system instructions, applicable project guidance, available skills and tool definitions. Keep this prefix stable between requests to allow prompt cache reuse.
- **Conversation** carries the exchanges needed to continue the task. A skill catalog belongs in the initial context. The contents of a skill the agent read during the task belong in the conversation.

**Compaction** reduces the working context by replacing earlier material with a shorter representation. Append the replacement and the range it covers to [session history](0005-use-session-history-as-agent-memory.md). The original events remain searchable and live executions continue under the same supervisor.

### Text summaries

By default, replace an older prefix of the conversation with a plain text summary. Preserve the goal, constraints, decisions and unfinished work. Give the model the covered sequence range and tell it how to query the originals. Keep recent exchanges verbatim and keep each batch of tool calls together with its results. A later summary incorporates the previous summary and the exchanges newly covered.

When assembling the compacted context, the harness can reload guidance such as `AGENTS.md`, the skill catalog and tool definitions. Record what the harness supplies so a later reader can distinguish the instructions in effect at different points in the session.

### Reconstructing context

To reconstruct context at a given point, use the latest replacement recorded by then for the current conversation. Suppose event 121 summarizes the conversation through event 90. A fork at 120 cannot use that summary. At 121, the harness assembles the initial context, the summary and the conversation from events 91 through 120, in that order.

A provider may supply its own replacement, including opaque state and retained messages. The provider adapter preserves the order and extent of that replacement. It determines which parts of the initial context can be refreshed independently.

## Consequences

The session can grow even as the model's working context shrinks. Reopening a session can reuse the recorded replacement without generating another summary. A provider-specific replacement can limit [which models can continue the conversation](0007-make-context-handoff-explicit.md).
