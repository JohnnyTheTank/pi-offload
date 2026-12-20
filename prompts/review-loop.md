---

description: Implement with a worker subagent, review with a reviewer subagent, repeat until the review passes
argument-hint: "<what to change>"
---

Run a review loop for this change, using background tasks:

$ARGUMENTS

1. Start one task with `delegate`, agent `worker`, that makes the change. Give it the goal, the relevant files, and what counts as done. If the project has a quick check for this area (a focused test run, a type check), pass it as `verify`. Then end your turn.
2. When the worker's result arrives, start one task with agent `reviewer`. Ask it to review the uncommitted changes (`git diff`, plus new files from `git status`) against the goal above, and to report only defects the changes introduce. Then end your turn.
3. When the review arrives:
   - "Merge verdict: OK" or "No issues found.": stop and go to step 4.
   - P0 or P1 findings: send them to the worker with `task_steer` (same task id, so it keeps its context), quoting each finding with its file:line. When its result arrives, go back to step 2 with a new reviewer task.
   - Only P2 findings: list them for the user and stop.
     Run at most 3 rounds of review. After the third, stop and report what is still open.
4. Report to the user in a few lines: what changed (files), the verify outcome if there was one, how many rounds it took, and anything left open. Do not repeat the full reports.

Do not make the change or the review yourself. Between steps, wait for the results to arrive as messages; do not poll.
