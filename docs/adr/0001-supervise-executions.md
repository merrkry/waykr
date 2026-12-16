---
status: accepted
date: 2026-12-16
---

# Supervise programs and the work they compose

## Context and problem statement

A program has read local commits and is waiting for remote issues. The user adds a CI filter. How can the caller regain control promptly, let the join finish and submit a filter that uses the join's eventual result?

## Considered options

- Keep only external commands alive. This releases the orchestration runtime promptly, but a later caller has to reconstruct the join and recover its inputs.
- Keep programs alive and expose their output to the observer. The join can finish, but later programs need an exchange mechanism arranged in advance to reuse its value.
- Give every supervised computation an identity and a reusable result, including the programs that coordinate other work.

## Decision outcome

Use one execution model for all supervised computations. The session supervisor tracks identity, available channels, state, control requests and retained outcomes. A runtime owns the live continuation of each program. The program can depend on an existing execution by ID and publish its own result under the same rules.

An observation has its own lifetime. Ending it releases the observer without unwinding the program or changing the meaning of a pending language-level await. A caller can discover work by session even if it lost the original response.

Only explicit cancellation targets running executions. A launch relationship or a data dependency alone never propagates cancellation. The supervisor tracks a request separately from the eventual outcome because cleanup can take time.

## Consequences

The [composition experiment](../experiments/cross-turn-composition.md) can exercise the entire contract without a model. A slow query need not cause another inference or a second submission.

Suspended programs retain runtime resources. Independent executions can outlive every interested caller, and cyclic dependencies can block indefinitely. Clients need discovery and explicit control. Admission limits, result retention and any future dependency management require separate decisions.
