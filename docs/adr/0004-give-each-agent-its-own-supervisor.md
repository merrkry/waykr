---
status: accepted
date: 2026-12-18
---

# Give each agent its own execution supervisor

## Context and problem statement

One agent starts a development server. Another runs tests against it. Both need access to the server, but who can stop the execution, consume its output or release its result? Conversely, a single agent may coordinate work across several repositories and machines in one program.

## Considered options

- Give each environment a supervisor. Agents working in the same environment can reuse each other's executions directly. They also compete for execution slots and retained output. Isolating their control operations and tracking who still needs a result requires additional ownership rules.
- Give each agent a supervisor. Ownership follows the agent across environments. Agents coordinate through resources they can both access or through communication tools.

## Decision outcome

The harness gives each active agent its own execution supervisor. Only one agent controls it at a time. The supervisor manages every execution the agent starts, including those launched recursively by other executions. It controls admission, tracks output consumption and retains results.

Within the harness, the agent loop decides when to invoke the model. The supervisor keeps work running even while the loop is idle. The harness manages the supervisor's lifetime independently of individual turns and client connections.

At a [handoff](0006-assemble-and-reuse-model-context.md#portability-and-handoff), the harness can transfer ownership of the live supervisor as a whole between turns. The previous agent relinquishes control before its successor takes over. Running executions keep their identities. The supervisor preserves quotas, retained results, pending notifications and each reader's position in the output.

A **backend** determines how a computation runs. An **environment** provides the external state and capabilities it can access. For example, a process backend can run Git in a local checkout or on a remote machine. File reads, edits and commands targeting the same environment see the same filesystem.

An agent can use multiple environments. Agents can share an environment while retaining separate supervisors. In the server example, the second agent connects to the server over the network. To request a restart, it can send a message to the first agent, which controls the server execution.

## Consequences

One agent cannot consume another's execution slots or drain its output through Waykr. Agents sharing a machine can still compete for CPU, modify the same files or interfere with each other through the OS. The environment determines the extent of that isolation.

An execution's identity is local to the supervisor that started it. Inheriting [session history](0005-use-session-history-as-agent-memory.md) alone gives an agent past observations of that execution. If the original supervisor is gone, a new one cannot recover the execution from those observations.
