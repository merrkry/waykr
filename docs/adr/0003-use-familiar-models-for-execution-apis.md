---
status: accepted
date: 2026-12-16
---

# Design execution APIs for familiarity and explicitness

## Context and problem statement

In [Recursive Codemode](../recursive-codemode.md), an agent can connect the output of one execution to the input of another. Can it predict how to make that connection, when data will flow and what will happen if either end closes? The answer should carry over when the agent switches backends.

## Considered options

- Expose each backend’s native API. This preserves its idioms but makes the agent learn a different way to compose each pair of backends.
- Mirror Unix system calls throughout. This gives the agent a familiar process model but carries assumptions about ownership and lifetimes into operations with different semantics.
- Build on familiar abstractions and make consequential choices explicit in the API. This takes more design work where familiar models disagree.

## Decision outcome

### Familiarity

Design around operations and relationships the agent already knows. Use the Unix process model for managing work. An ID identifies a computation across turns, streams connect computations, and signals let a caller intervene.

For I/O, organize the API around what each endpoint supports. A reader can supply bytes to a writer whether those bytes come from a file or a running process. Closing the writer lets the receiving execution finish reading and continue computing. The same composition should work across backends without the caller having to copy data between them by hand.

Choose the familiar model that best predicts the behavior. For example, [`waitpid`](https://man7.org/linux/man-pages/man2/waitpid.2.html) collects a child’s termination status once. Several Waykr executions can independently await the same retained result. A JavaScript promise captures that relationship more closely.

### Explicitness

Make the properties of a resource and the effects of an operation apparent from the types, names and expressions the agent uses. When a familiar shorthand hides a choice that changes the outcome, expose that choice at the call site.

- **Live and fixed data.** A live stream may produce more bytes. A snapshot fixes the range available now. Make taking a snapshot an explicit operation so the caller can tell whether future output is included.
- **Waiting and control.** Distinguish checking the current state from waiting for completion. Make the target of cancellation clear so the caller can end a wait while leaving the execution running.
- **Representation.** Distinguish JSON values from bytes. Let the caller choose between writing text and serializing JSON. For the string `hello`, that choice determines whether the bytes include quotation marks.

### Reading output

Model a reader like an iterator. The execution handle identifies the computation. Each reader holds its own position in the retained output. Starting an execution or passing its handle consumes no output.

A program can read a complete value in one operation or return an execution handle to show output to the model. It only needs to keep a reader when processing output incrementally.

The harness follows the same rule. It keeps a reader across turns for each execution it observes and advances that reader only past output delivered to the model. If the harness has shown 20 lines of a build log, it resumes at line 21 even if a program has since scanned the entire log.

## Consequences

Shared abstractions let the agent reuse a composition across backends. Explicit operations can take more words. Convenience methods are useful when they preserve the same choices, such as a text writer that handles UTF-8 encoding while still making the choice of text visible.

Independent readers can inspect the same output in any order. Sharing a position implicitly would make each program’s input depend on which program reads first. Resuming another program’s scan or dividing a stream among workers would require additional APIs to make those choices explicit.
