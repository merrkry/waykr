# What does QuickJS add to a call?

Planned. The [QuickJS decision](../adr/0002-use-quickjs-for-orchestration.md) assumes that short orchestration programs start cheaply and many can stay suspended at once. Both costs depend on how Waykr embeds the engine. Run these comparisons directly against the supervisor on Node and Bun.

## Short calls

Launch the same local command directly through the supervisor and through a QuickJS program that only forwards its arguments. Keep the executable, inputs and output handling identical. Measure submission to first output and submission to completion. Report the first call in a fresh host separately from repeated calls in the same session.

If the extra time is substantial compared with the command itself, isolate worker startup, engine initialization and argument transfer. Compare a warm worker with a fresh one before considering a direct model entry point for frequent calls.

## Suspended programs

Start increasing numbers of QuickJS programs that await the same controlled result. Once all are waiting, time an independent observation and the launch of a new program. Release the result and verify that every waiter finishes. Repeat with one program launching the waiters itself to expose limits that could prevent its dependencies from starting.

Record resident memory, worker count and observation latency at each level, then measure memory after cleanup. Compare hosting strategies with the same inputs and result sizes. If each waiter occupies a worker, use the measured cost and any stalled launches to guide how the supervisor admits new work.
