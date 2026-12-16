---
status: accepted
date: 2026-12-16
---

# Build a headless agent on Pi

## Context and problem statement

An editor can provide its own interface for several agents. An application may call an agent as one step in a larger task. Both need a way to start a session, send input and follow progress without launching a terminal UI. The [execution supervisor](../recursive-codemode.md#the-harness-as-execution-supervisor) also needs to run independently so that its behavior can be tested without a model or a user interface.

## Considered options

- Extend Pi's coding agent. This gives us a ready-made interactive application and ties integration to its session and tool lifecycle.
- Build a headless agent from Pi libraries. This leaves Waykr in control of how a client interacts with ongoing work.
- Implement the model integrations and agent loop ourselves. This gives us control over both at the cost of maintaining provider support.

## Decision outcome

Build a headless agent with a programmatic session API first. Use [Pi](https://github.com/earendil-works/pi#packages) for model access through `pi-ai` and the agent loop through `pi-agent-core`. Expose the same agent to editors through the Agent Client Protocol (ACP). Applications can embed it directly.

The agent loop uses the supervisor to observe work. The loop decides when to accept input and when to ask the model for another decision.

## Consequences

Waykr manages sessions, integrates tools and decides which execution events enter the model's context. A terminal UI can be another client.

The [prototype](../../src/codemode/README.md) uses `pi-codemode`. Its place in the [QuickJS backend](0002-use-quickjs-for-orchestration.md) remains open. The integration must allow a program to continue after an observation ends and make its return value available independently of what the agent displays.
