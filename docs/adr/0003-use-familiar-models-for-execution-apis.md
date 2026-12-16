---
status: accepted
date: 2026-12-16
---

# Use familiar mental models for execution APIs

## Context and problem statement

In [Recursive Codemode](../recursive-codemode.md), an agent can start a computation, connect its output to another computation and come back later for the result. A program it writes can do the same things. How much can the agent infer about these operations from what it already knows about Unix and the language it is writing?

## Considered options

- Give each backend its own vocabulary. This fits each runtime but requires the agent to learn how to perform the same operation several times.
- Mirror Unix system calls. Familiar names bring precise expectations about process ownership, waiting and resource lifetimes that can break down across turns.
- Reuse familiar concepts where the behavior matches. Make differences visible in the names and types the agent sees.

## Decision outcome

Use the Unix process model as the starting point for execution management. An execution ID identifies work much like a PID. Streams carry data between executions. Signals request changes to running work. The target of an operation matters. Ending a wait lets the caller continue while the execution keeps running.

Use the same vocabulary across backends for operations with the same behavior. Within a language binding, follow familiar language and library conventions. **Names should tell the agent when an operation can wait, change a resource’s lifetime or convert data.**

| What the agent needs to predict | Example names | Expected behavior |
| --- | --- | --- |
| When can I continue? | `status` and `waitForCompletion` | Check the current state immediately or wait until the execution ends. |
| What will stop? | `stdin.close` and `execution.cancel` | Closing stdin ends input. Requesting cancellation targets the execution. |
| Which data will I get? | `snapshot` and `follow` | A snapshot fixes the range available now. Following a stream can include future output. |
| Which bytes will I send? | `writeText` and `writeJson` | Writing the text `hello` sends five UTF-8 bytes. Writing the same string as JSON also sends the surrounding quotes. |

When a familiar name would imply the wrong behavior, choose a more descriptive one. For example, [`waitpid`](https://man7.org/linux/man-pages/man2/waitpid.2.html) collects a child’s termination status once. In Waykr, several executions can independently await the same retained result. A promise is a closer model for that dependency in JavaScript.

## Consequences

An agent can apply what it learned from one backend when it uses another. Some calls take more words, and backend-specific capabilities still need their own names. A useful review question is whether replacing one backend with another would silently change what a call waits for, consumes or closes.
