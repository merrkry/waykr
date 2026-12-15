# Waykr

Waykr is a headless agent built on [Pi](https://github.com/earendil-works/pi). It is designed for applications that embed an agent and editors that connect through the Agent Client Protocol (ACP).

> What is the smallest set of primitives sufficient for expressive, composable, and non-blocking agent execution?

Waykr builds on the way Codex handles long-running commands. The model combines shell commands, interpreters, and remote tools in JavaScript. Quick calls return results directly. If an operation takes longer, the agent can work on something else and check back later.

Waykr is in the design stage. See the [design principles](docs/design-principles.md), [architecture decisions](docs/adr/), and [open questions about async execution](docs/experiments/async-execution.md).
