---
status: accepted
date: 2026-12-16
---

# Use QuickJS to orchestrate multiple execution backends

## Context and problem statement

A JavaScript program can query an issue tracker through MCP and start a local Python script to analyze the response. The script needs the data. Giving Python access to the tool registry, live connections and execution controls would require a language binding and a way to communicate with the host.

Three choices can vary independently. Which programs can the supervisor run? Which languages can the model submit directly? Which programs can themselves start, reference and control executions?

## Considered options

- Expose every backend to the model and provide a full orchestration binding in each language. Programs can coordinate work wherever they run, at the cost of maintaining several interfaces.
- Expose several languages to the model and provide orchestration in JavaScript. Simple process calls can skip QuickJS, while the model has to choose an entry point.
- Give the model one JavaScript entry point with access to every execution backend. This concentrates tool discovery and orchestration in one language and adds a wrapper to simple process calls.

## Decision outcome

Start with one model entry point. The model submits JavaScript to QuickJS through the harness. QuickJS programs can discover and call Model Context Protocol (MCP) tools, spawn processes directly, launch other QuickJS programs and use the public results of existing executions. Launching another orchestration program makes recursive composition possible.

The [supervisor](0001-supervise-executions.md) runs independently of the harness. It manages QuickJS workers and processes under the same execution model. A process can run Python, Node.js or Bash using its own runtime and libraries. It can participate through ordinary I/O and an exit status without a supervisor binding. An ordinary call to an MCP tool inside QuickJS can remain part of the calling program.

The Pi-based harness handles model interaction, steering, inference scheduling and editor integration through ACP. Applications and tests can drive the supervisor without an agent.

## Consequences

The QuickJS backend owns the tool catalog and orchestration bindings. The supervisor must keep responding to observers while a worker waits for another execution. Runtime adapters need a way to convey structured data when exit status and byte streams alone are insufficient.

If many programs only forward source code to an interpreter, [measure the cost](../experiments/cross-turn-composition.md) of quoting and worker startup. A direct submission path could remove that overhead. Adding a supervisor binding to the interpreter would be a separate decision driven by demand for orchestration inside that language.
