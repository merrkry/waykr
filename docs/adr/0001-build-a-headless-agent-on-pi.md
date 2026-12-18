---
status: accepted
date: 2026-12-16
---

# Build a headless agent on Pi

## Context and problem statement

An editor can provide its own interface for several agents. An application may call an agent as one step in a larger task. Both need a way to start a session, send input and follow progress without launching a terminal UI.

## Considered options

- Extend Pi's coding agent. This gives us a ready-made interactive application and ties integration to its session and tool lifecycle.
- Use Pi's agent loop and model adapters. The loop retains every message until the current run finishes, even when the next request uses a compacted history.
- Use Pi's model adapters with a Waykr loop. Waykr can release old messages after compaction and stop waiting for an unresponsive provider.
- Implement the model integrations and agent loop ourselves. This gives us control over both at the cost of maintaining provider support.

## Decision outcome

Build a headless agent with a programmatic session API first. Use [Pi](https://github.com/earendil-works/pi#packages) for model access through `pi-ai` and implement the agent loop in Waykr. Expose the same agent to editors through the Agent Client Protocol (ACP). Applications can embed it directly.

## Consequences

Pi handles provider integrations. Waykr owns the active context, tool scheduling, interruption and recovery from context overflow. The loop derives each request from the current [session context](0006-assemble-and-reuse-model-context.md). The [supervisor](0004-give-each-agent-its-own-supervisor.md) can keep executions alive across runs.
