# Composing executions

An **execution** is a running or finished computation with a stable identity in a session. The [supervisor](adr/0001-supervise-executions.md) lets clients submit work, discover it, exchange data with it, observe it and request cancellation. A program running under supervision can itself be a client.

## Let a program finish the plan it already has

A program can read commits, wait for an issue query and join the two datasets. Its runtime keeps the commits, local variables and remaining code alive while the query runs. The observer can leave at any point. When the query completes, the runtime continues the join without another model call.

The program publishes the join as its result. Another program can wait for that result, filter it and publish its own result in turn. We call this **recursive Codemode**. It works across turns because the consumer uses the same reference whether the producer is still running or has finished. The producer's private variables stay in its runtime.

## Input, output, results and signals

| Part of an execution | Process example | QuickJS example |
| --- | --- | --- |
| Input | Bytes written to stdin, followed by EOF | Program inputs supplied by the binding |
| Output | Bytes on stdout and stderr | Progress text and images |
| Result | Exit status, including a nonzero exit code | The value returned by the program |
| Control | A request to cancel a process | A request to stop a worker |
| Observation | State and a range of output bytes | State and a bounded view of published data |

Backends expose the capabilities they support. Input can end while the computation continues. Output can feed another program before a result exists. Reading an exit status alone cannot recover the bytes written to stdout.

A successful execution publishes its result once. Multiple consumers can retrieve the same value within its retention period. Failure and cancellation are terminal outcomes that consumers can handle. An expired result must be distinguishable from an unknown execution. Returning a partial value as a complete result could silently change a program's answer.

Files, database rows and remote issues are **external state**. A program can return a path to a report. A second read of the result gives the same path, even if another program has overwritten the report. A caller that needs the original contents must preserve them separately. Cancellation cannot undo writes already made.

## Give each observer its own budget

An observation bounds one caller's wait and how much output it receives. When either allowance runs out, the caller can keep the execution ID and a cursor for the next read. One observer advancing its cursor leaves other readers unaffected. If retained output has a gap, report it explicitly.

A program waiting for a result can stay suspended across any number of observations. Rendering a preview for a model leaves the published value intact. Resource limits on the execution itself are a separate policy. Exhaustion must be visible to the caller.

## Keep control explicit

Starting an execution or depending on it creates no automatic cancellation rule. If two programs wait for the same query, cancelling one waiter leaves the query and the other waiter running. The same rule applies when the program that launched the query exits or fails. Cancellation requires an explicit request targeting the execution. The caller can observe the eventual outcome after the request returns.

The [harness](adr/0002-separate-runtimes-and-clients.md) chooses when to stop observing, which work to cancel and when to ask the model for another decision. The supervisor must remain responsive even if a program blocks.
