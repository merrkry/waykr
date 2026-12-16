# Responsiveness and recursive composition

Planned. Test [execution supervision](../adr/0001-supervise-executions.md) directly for composition and resource use. Add the [agent harness](../adr/0002-separate-runtimes-and-clients.md) to measure responsiveness to user input and external events.

## Can the agent react while work continues?

Hold an issue query open. In one run, send a user instruction while the harness is observing the join. In another, deliver a CI completion from independent work. Check that the harness can act on either event before the query returns. Record the time from each event to the end of the observation and to the first response separately.

Then release the query while the harness is busy. Check that the program resumes the join without waiting for another inference. A harness that returns promptly but loses the join fails the second check.

## Can a new program extend work already in progress?

The same filter program should produce the same result whether it starts before or after a join completes. Neither schedule should require a model call to reconstruct the join.

Use a local issue source whose response the test controls. Record every query and every submission. Use explicit signals for progress and a test clock for observation deadlines.

1. Submit a QuickJS program that reads commits for issues 7 and 9, waits for issues 7, 9 and 11, then returns the matching issue IDs. Hold the issue response until the commits have been read.
2. Let the first observation expire. Check that it reports a running execution with a discoverable ID. Allow no resubmission of the join.
3. In the first run, submit the filter while the join is pending. The filter starts its CI query and waits for the join's result concurrently. Confirm the CI query starts before releasing the issues.
4. In the second run, release the issues and let the join finish with no observer attached. Then submit the identical filter.
5. In both runs, CI reports a verified fix for issue 7. Check that the join returns both 7 and 9 and the filter returns only 9. Assert one issue query and one join per run.
6. Repeat each schedule with a third QuickJS program that launches the filter itself and counts its result. Confirm the count is one and the join still runs only once.

## Can JavaScript coordinate other runtimes?

Have a QuickJS program call a local MCP tool, then launch a Python file directly with the returned issues. The file reads local commits and writes the matches. Check the actual matches against known IDs, including an empty match set. Verify one tool call, one Python invocation and no intermediate model call. Run Python without MCP access or a supervisor binding.

Repeat with a script that exits successfully but emits malformed or incomplete data. Compare a JSON document on stdout with a separate result channel. Check how each handles diagnostics, output retention limits and validation errors.

## Can independent callers share work safely?

- Have two programs consume the same result. Limit one observer to a short excerpt and check that both programs receive the complete value.
- Give two observers independent cursors. Advance one, then let history expire. Check that the other sees either its requested range or an explicit gap.
- Under the initial explicit cancellation policy, cancel one waiter and verify that another receives the result. Repeat with the launcher exiting. Record work left running with no interested callers to assess the cost of this policy.
- Fail the producer in one run and explicitly cancel it in another. Verify that every waiter can distinguish the two outcomes. Verify that reading an expired result never resubmits work.
- Block one runtime while another client lists executions and ends an observation. Verify that client deadlines still hold. Explicitly cancel any work left running at teardown.

## What does preserving the program cost?

Compare a live program with a client that reconstructs the join from stored inputs. Vary issue latency around the observation deadline, result size and concurrent waiters. Measure time from issue availability to join completion, retained memory, worker count and bytes copied. Use these measurements to evaluate admission and retention limits.

## Would a direct interpreter entry point help?

Count how often JavaScript only forwards source to a process. For those calls, compare direct submission with a QuickJS wrapper. Measure source size after quoting, startup time and time to first output. Keep the process and its available APIs identical in both runs. This isolates the cost of the entry point from the cost of supporting another orchestration language.

Keep provider access opt-in.
