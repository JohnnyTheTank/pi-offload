# Worktree isolation

Subagents share your working tree by default. That is the right choice for most tasks, but two subagents editing the same files at the same time will interfere. With worktree isolation, a task gets its own checkout on its own branch.

Use it when:

- several tasks change code in parallel,
- a change is experimental and you want to review it before it touches your checkout,
- you want a clean branch per task to merge or throw away.

## Turning it on

- Per task: the main agent passes `isolation: "worktree"` to `delegate`. Ask for it ("do this in a worktree"), or let the main agent decide. Its instructions tell it to use worktrees for parallel edits.
- Per agent: `isolation: worktree` in an [agent file](agents.md) applies to every task of that agent.

## What happens

1. **Start.** pi-offload runs `git worktree add -b offload/<id>-<title>-<hash>` from the current `HEAD`. If your checkout has uncommitted changes (modified, staged or new files, but not ignored ones), it first makes a snapshot commit of them on top of `HEAD` and starts from that, so the subagent sees what you see. The snapshot is built in a temporary index: your index, stash and branch stay as they are. The worktree lives in your temp directory under `pi-offload-worktrees/<repo>-<hash>/`. If you delegated from a subdirectory, the subagent starts in the same subdirectory of the worktree.
2. **Work.** The subagent edits, builds and tests inside the worktree. Its prompt tells it which branch it is on, and that dependencies such as `node_modules` may need installing.
3. **Finish.** All changes are committed on the branch (`git add -A`, then a commit named after the task, with hooks skipped). The result message names the branch, the number of commits, a diffstat, and commands to review and merge.
4. **Continue.** `/steer` on a finished worktree task continues on the same branch, in the same worktree if it still exists, or in a new worktree on that branch.
5. **Cleanup.** When the task's session is released (pi exits, or more than `maxRetained` finished tasks), uncommitted work is committed as "work in progress" and the worktree is removed. The branch stays if it has commits and is deleted if it has none.

If your checkout had no uncommitted changes when the task started, review and merge the branch as usual:

```bash
git log --oneline main..offload/t3-csv-export-1a2b
git diff main...offload/t3-csv-export-1a2b
git merge offload/t3-csv-export-1a2b
```

Git deletes the branch (`git branch -d …`) only once its worktree is gone, see Cleanup above.

Or bring the task's changes into your checkout as uncommitted changes, without a merge commit:

```text
/offload apply t3
```

This applies the diff of the branch against its base to your files. It does not commit, does not stage, and changes nothing if any part of the diff does not fit; then it shows the `git apply --3way` command that applies with conflict markers instead.

If the task started from a snapshot of uncommitted changes, do not merge. Use `/offload apply` (or `git diff <base> <branch> | git apply`, as the result message shows). Merging the branch would also commit the snapshot, that is, your own uncommitted changes. The result message says which case applies.

## Requirements and limits

- The working directory must be inside a git repository with at least one commit. Otherwise the task fails right after it started, its error says why, and the main agent can start it again without isolation.
- The worktree starts from your checkout as it is, uncommitted changes included. Changes you make after the task started are not visible to it.
- Ignored files are not copied. Dependencies, build output and `.env` files have to be installed or created in the worktree.
- Commits skip git hooks (`--no-verify`) so a failing hook cannot lose the subagent's work. Run your checks before merging.
- If git has no user identity configured, commits are made as `pi-offload <pi-offload@localhost>`.
- Isolation covers git changes only. The subagent can still run any command and reach files outside the worktree. It is not a sandbox.

## Stale worktrees

If pi crashes, worktrees can be left behind. `/offload doctor` lists `offload/*` worktrees that no task uses, with the command to remove each one. To remove them all:

```bash
git worktree list | grep offload/
git worktree remove --force <path>
git worktree prune
```
