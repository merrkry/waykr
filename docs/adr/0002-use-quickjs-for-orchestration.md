---
status: accepted
date: 2026-12-16
---

# Use QuickJS for orchestration

## Context and problem statement

[Recursive Codemode](../recursive-codemode.md) lets a program launch other programs, including more orchestration programs. A routine call might do little more than start Git. A single loop might start dozens of programs that spend most of their lives waiting for data. Startup cost matters on the first path. Memory per live instance matters on the second.

A supervised execution can run in any language. Coordinating other executions requires bindings to discover tools, start work and use its results. Which language should provide that orchestration layer?

## Considered options

- Provide bindings for each language. Programs can coordinate work wherever they run, but every binding needs its own conventions for discovery, data exchange and lifecycle management.
- Use Node.js. JavaScript promises make it easy to start work now and await its result later. Running each orchestration program in a separate process keeps a full Node.js runtime alive for each suspended program.
- Use Python. Its libraries cover many tasks directly. As with Node.js, a process per program keeps an interpreter alive for each suspended program. With [asyncio](https://docs.python.org/3/library/asyncio-task.html#coroutines), starting a coroutine concurrently requires a separate scheduling step.
- Embed QuickJS. It supports JavaScript promises and lets the host run many independent JavaScript runtimes within one process.

## Decision outcome

Use QuickJS as the orchestration layer. The model submits JavaScript through a single entry point. Expose bindings for launching processes and other QuickJS programs, referencing existing executions, exchanging data and observing or controlling work. Put Model Context Protocol (MCP) tool discovery and invocation behind the same JavaScript interface.

[QuickJS](https://bellard.org/quickjs/) targets small embeddable runtimes with low startup cost. It supports [multiple independent heaps](https://bellard.org/quickjs/quickjs.html#Runtime-and-contexts). These properties suit short calls and programs that create more executions. Only the coordination logic needs to run there. Programs can delegate computation and I/O to Bash, Node.js or Python.

## Consequences

A QuickJS program can run a Python script directly, without a shell or a Python supervisor binding. The cost is an extra JavaScript wrapper even when the entire task fits in Python.
