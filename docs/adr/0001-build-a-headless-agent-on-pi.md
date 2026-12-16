---
status: accepted
date: 2026-12-16
---

# Build a headless agent on Pi

## Context and problem statement

An editor can provide its own interface for several agents. An application may call an agent as one step in a larger task. Both need a way to start a session, send input and follow progress without launching a terminal UI.

## Considered options

- Extend Pi's coding agent. This gives us a ready-made interactive application and ties integration to its session and tool lifecycle.
- Build a headless agent from Pi libraries. This leaves Waykr in control of how a client interacts with ongoing work.
- Implement the model integrations and agent loop ourselves. This gives us control over both at the cost of maintaining provider support.

## Decision outcome

Build a headless agent with a programmatic session API first. Use [Pi](https://github.com/earendil-works/pi#packages) for model access through `pi-ai` and the agent loop through `pi-agent-core`. Expose the same agent to editors through the Agent Client Protocol (ACP). Applications can embed it directly.

## Consequences

Pi handles provider integrations and the agent loop. Waykr manages sessions, supplies tools and maintains the ACP adapter. Editors and other clients provide the user interface.
