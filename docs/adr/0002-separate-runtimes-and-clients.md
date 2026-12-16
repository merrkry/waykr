---
status: accepted
date: 2026-12-16
---

# Separate the supervisor, runtimes and clients

## Context and problem statement

A coding agent needs a model loop, tool discovery and interaction with an editor. A program joining two results needs none of those facilities. Which component should own each responsibility?

## Considered options

- Let the agent loop own execution state. This makes turn handling convenient but ties the lifetime of a program to the client driving it.
- Use one shared interpreter for every program. In-memory references are convenient, but all clients inherit the interpreter's language and heap lifetime.
- Provide an independent supervisor with runtime backends and separate clients.

## Decision outcome

Build the [execution supervisor](0001-supervise-executions.md) as a component that an application or test can drive directly. Keep the scheduling of observations independent of the programs being observed.

- **QuickJS** runs JavaScript programs through Pi Codemode. Its backend owns the JavaScript tool bindings, including discovery and invocation of Model Context Protocol (MCP) tools. A client can submit a QuickJS program that calls MCP and returns a result for another runtime to use.
- **Process** runs native commands and interpreters such as Bash, Python and Node.js. A client can submit a process directly. A language binding can give a program access to supervised executions.
- **Agent harness** uses Pi for model access and the agent loop. It decides when to observe, yield to user input, request cancellation or run inference. Editor interaction through the Agent Client Protocol (ACP) belongs here.

A call inside a program can remain an ordinary function call. Only separately submitted work needs an execution identity. Call depth plays no role in the supervisor's data model.

## Consequences

A client can exercise both backends without provider credentials. Adding a runtime requires a way to exchange public values and report its capabilities. Runtime-specific facilities such as MCP discovery stay local to their backend. A process that needs such a facility can consume a result published by a QuickJS execution.
