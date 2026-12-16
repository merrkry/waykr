---
status: accepted
date: 2026-12-16
---

# Use QuickJS for orchestration

## Context and problem statement

[Recursive Code Mode](../recursive-code-mode.md) lets a program launch other programs, including more orchestration programs. A routine call might do little more than start Git. A single loop might start dozens of programs that spend most of their lives waiting for data. Startup cost matters on the first path. Memory per live instance matters on the second.

The execution model allows the agent to submit a Python or Node.js program directly, even one that writes files or contacts remote services. Giving that program the ability to discover tools and coordinate other executions is a separate choice. Where should we implement those bindings?

## Considered options

- Provide orchestration bindings for each language. Programs gain access to the supervisor wherever they run, but every binding needs discovery, handles, data exchange and lifecycle rules.
- Use a full Node.js process for each orchestration program. Its libraries are useful for application code. Each waiting program also keeps a process alive.
- Embed QuickJS for orchestration. Programs share one JavaScript interface and can delegate work that needs a particular runtime or library.

## Decision outcome

Start with a single entry point for the model. It submits JavaScript to QuickJS. Expose bindings for launching processes and other QuickJS programs, referencing existing executions, exchanging data and observing or controlling work. Put Model Context Protocol (MCP) tool discovery and invocation behind the same JavaScript interface.

[QuickJS](https://bellard.org/quickjs/) targets small embeddable runtimes with low startup cost. It supports [multiple independent heaps](https://bellard.org/quickjs/quickjs.html#Runtime-and-contexts). These properties suit short calls and programs that create more executions. Only the coordination logic needs to run there. Programs can delegate computation and I/O to Bash, Node.js or Python.

## Consequences

A QuickJS program can run a Python script directly, without a shell or a Python supervisor binding. The cost is an extra JavaScript wrapper even when the entire task fits in Python. Giving the model a direct Python entry point later would be an independent optimization.

The embedding determines how much a live program actually costs. Worker startup, host bindings and data transfer can dominate engine costs. [Measure the complete path](../experiments/quickjs-overhead.md) before choosing how to host many concurrent programs. The [choice of Pi for the agent](0001-build-a-headless-agent-on-pi.md) leaves that implementation open.
