---
status: accepted
date: 2026-12-15
---

# Build a headless agent on Pi

## Context and problem statement

What kind of application should Waykr be? We want to build on an existing approach to tool composition and let people use the agent in the applications where they already work.

Pi and Codex both use Codemode to compose tools. Waykr needs a language that supports concurrent I/O and an execution environment where the host controls access to external operations.

Editors and agent development environments can offer several agents and model providers through one interface. Other applications call an agent as one step in a larger task. Neither use case requires a terminal interface of our own.

## Considered options

- Extend Pi's coding agent and use its existing application and tool registry.
- Build a headless agent on Pi's libraries and supply our own tools.
- Build a headless agent with a custom model loop and an embedded language runtime.

## Decision outcome

Build a headless agent on Pi's libraries. Use JavaScript for tool composition. The model can express dependencies with `await`, start independent operations together, and transform structured results in the same language. [Pi Codemode](https://github.com/earendil-works/pi/blob/main/packages/codemode/README.md) runs that code in QuickJS and lets Waykr choose which host functions it can call.

Use `pi-ai` for model access, `pi-agent-core` for the agent loop, and `pi-codemode` for script execution. Reusing these libraries lets us focus on the [async layer for external operations](0002-use-one-async-layer-for-external-operations.md) without first building provider integrations or embedding QuickJS ourselves.

Expose a programmatic session API and build an Agent Client Protocol (ACP) adapter on it. Applications can embed Waykr directly. Editors can use the adapter and provide their own interface.

## Consequences

Waykr controls which tools are available through both entry points. It does not depend on `pi-coding-agent` or ship a terminal UI.

Choosing the libraries leaves session management, context compaction, and tool integration to Waykr. We accept that work because the runtime needs to coordinate what the model remembers with what is still running.
