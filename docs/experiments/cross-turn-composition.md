# Cross-turn composition

Planned. These experiments test [execution supervision](../adr/0001-supervise-executions.md) independently of the [agent harness](../adr/0002-separate-runtimes-and-clients.md).

## Can a new program extend work already in progress?

The same filter program should produce the same result whether it starts before or after a join completes. Neither schedule should require a model call to reconstruct the join.

Use a local issue source whose response the test controls. Record every query and every submission. Use explicit signals for progress and a test clock for observation deadlines.

1. Submit a program that reads commits for issues 7 and 9, waits for issues 7, 9 and 11, then returns the matching issue IDs. Hold the issue response until the commits have been read.
2. Let the first observation expire. Check that it reports a running execution with a discoverable ID. Allow no resubmission of the join.
3. In the first run, submit the filter while the join is pending. The filter starts its CI query and waits for the join's result concurrently. Confirm the CI query starts before releasing the issues.
4. In the second run, release the issues and let the join finish with no observer attached. Then submit the identical filter.
5. In both runs, CI reports a verified fix for issue 7. Check that the join returns both 7 and 9, the filter returns only 9 and a third program can count the filtered result. Assert one issue query and one join per run.

## Can independent callers share work safely?

- Have two programs consume the same result. Limit one observer to a short excerpt and check that both programs receive the complete value.
- Give two observers independent cursors. Advance one, then let history expire. Check that the other sees either its requested range or an explicit gap.
- Cancel one waiting program. Confirm the producer finishes and another waiter receives its result. Repeat with the launcher exiting while its submitted work is still running.
- Fail the producer in one run and explicitly cancel it in another. Verify that every waiter can distinguish the two outcomes. Verify that reading an expired result never resubmits work.
- Block one runtime while another client lists executions and ends an observation. Verify that client deadlines still hold. Explicitly cancel any work left running at teardown.

## What does preserving the program cost?

Compare a live program with a client that reconstructs the join from stored inputs. Vary issue latency around the observation deadline, result size and concurrent waiters. Measure time from issue availability to join completion, retained memory, worker count and bytes copied. Use these measurements to evaluate admission and retention limits.

A separate harness experiment can compare model calls, user response time and tokens spent recovering work after a change of plan. Keep provider access opt-in.
