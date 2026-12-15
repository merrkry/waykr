# Design principles

## Predictability

Even if the model usually estimates a call's duration and output size correctly, a single underestimate can be costly. A slow call can delay the next chance to act on a user's instructions for hours. A large response can fill the model's context in one turn.

Waykr therefore bounds both waiting time and output by default. A timeout or a log filter that the model has to request helps only when it anticipates the problem.

Both limits should preserve the model's options. When a wait ends, the model can check on the running operation later. When only an excerpt fits in context, the model should know what was omitted and how to inspect the rest.

## Composability

Control flow determines which calls run together and which depend on earlier results. JavaScript already gives a [Codemode script](adr/0001-build-a-headless-agent-on-pi.md) the means to express those relationships.

Data flow determines whether one call can use another's output without a trip through the model. A script can pass issue IDs from a structured search result to another tool. A summary that lists only issue titles breaks that composition, even if the script can call both tools.

Keep the program's data budget separate from the model's context budget. A script may need every record to compute a single count. If the program itself receives only a sample, it needs to know that before it reports a total.

## Primitives and ergonomics

When adding an API, ask what new behavior Waykr must implement and what new rules the model must learn. A small set of primitives can support many convenience functions.

For example, Bash and Python can both run as ordinary processes. A Python helper can take source code directly, saving the model a layer of shell quoting. It needs no waiting, cancellation, or output rules of its own.

The same principle applies to functions exposed to QuickJS. A plugin that gives scripts direct access to a library's I/O can bypass the wait budget. Even an asynchronous function can return a promise that never settles. Running the library in an external process lets it use its usual APIs while Waykr manages the [whole operation](adr/0002-use-one-async-layer-for-external-operations.md).

## State and references

Different kinds of state have different lifetimes.

- **Orchestration state** includes local variables and the script's position in the control flow. It ends with the round.
- **Live resources** such as running processes belong to the session. A later script can act on them through references.
- **Data** such as a completed report can outlive both the script and the process. A file lets different programs inspect and reuse it.

Keeping a resource alive only helps if the model can find it and understand why it matters. The session needs to account for work it started even when a script throws or its return value gets truncated. A persistent JavaScript variable would still leave the model with the same discovery problem.

Our working assumption is that files and resource references suffice across rounds. Before adding a REPL or a separate key-value store, identify [what a later script needs](experiments/async-execution.md#data-dependencies) that would be costly or impossible to recover this way.
