# Execution model

An agent should be able to respond to a new instruction or an external event while the programs it has submitted continue to run. Each program should resume as soon as the data it needs arrives.

An **execution** is a running or finished computation with a stable identity in a session. The [supervisor](adr/0001-supervise-executions.md) lets clients submit work, discover it, exchange data with it, observe it and request cancellation. A program with access to the supervisor can itself be a client.

## Let a program finish the plan it already has

A program can read commits, wait for an issue query and join the two datasets. Its runtime keeps the commits, local variables and remaining code alive while the query runs. The observer can leave at any point. When the query completes, the runtime continues the join without another model call.

The program publishes the join as its result. Another program can wait for that result, filter it and publish its own result in turn. This makes Codemode **recursively composable**. It works across turns because the consumer uses the same reference whether the producer is still running or has finished. The producer's private variables stay in its runtime.

## Orchestrate in JavaScript

The model submits JavaScript to QuickJS. JavaScript can discover and call tools, start a process, submit another QuickJS program and reference existing executions by ID. Ordinary language constructs express dependencies, including decisions based on intermediate values.

For example, a QuickJS program can fetch issues through MCP, start Python directly on a local script and pass it the issue data. Python can use its own libraries to join the issues with local commits. QuickJS can publish the matches for the next program. The issue list stays outside the model's context, and the Python script needs only a way to receive data and send back the matches.

A program can participate in a computation without knowing how to orchestrate other executions. The [runtime decision](adr/0002-separate-runtimes-and-clients.md) explains why one orchestration language suffices.

## Input, output, results and signals

| Part of an execution | Process example | QuickJS example |
| --- | --- | --- |
| Input | Bytes written to stdin, followed by EOF | Program inputs supplied by the binding |
| Output | Bytes on stdout and stderr | Progress text and images |
| Result | Exit status, including a nonzero exit code | The value returned by the program |
| Control | A request to cancel a process | A request to stop a worker |
| Observation | State and a range of output bytes | State and a bounded view of published data |

Backends expose the capabilities they support. Input can end while the computation continues. Output can feed another program before a result exists. A process exit status tells the caller how the process ended. To use the matches computed by Python, the caller also needs a data convention, such as a JSON document on stdout or a dedicated result channel.

A successful execution publishes its result once. Multiple consumers can retrieve the same value within its retention period. Failure and cancellation are terminal outcomes that consumers can handle. An expired result must be distinguishable from an unknown execution. Returning a partial value as a complete result could silently change a program's answer.

Files, database rows and remote issues are **external state**. A program can return a path to a report. A second read of the result gives the same path, even if another program has overwritten the report. A caller that needs the original contents must preserve them separately. Cancellation cannot undo writes already made.

## Give each observer its own budget

An observation bounds one caller's wait and how much output it receives. When either allowance runs out, the caller can keep the execution ID and a cursor for the next read. One observer advancing its cursor leaves other readers unaffected. If retained output has a gap, report it explicitly.

A program waiting for a result can stay suspended across any number of observations. Rendering a preview for a model leaves the published value intact. Resource limits on the execution itself are a separate policy. Exhaustion must be visible to the caller.

## Respond while programs run

The [harness](adr/0002-separate-runtimes-and-clients.md) chooses when to end an observation and when to ask the model for another decision. A user message can interrupt an observation. A CI completion can unblock a program even while the model is busy elsewhere. The supervisor must remain responsive when an execution blocks.

Ending an observation leaves the computation running. A separate control request can change the computation itself. A caller can observe the eventual outcome after the request returns.
