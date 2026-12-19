# Watching

A subagent often has to wait: for an error in a log, for a build to finish, for a server to come up. Done with `sleep` and `tail` in a loop, every look is a model call, and a subagent that sits in `tail -f` hears nothing you tell it. The `watch` tool waits without either problem.

```
 t1 ──watch(file, pattern)──► waits, no model calls ──► a line matches ──► t1 reports it and watches again
                                    │
                                    └── a message for t1 arrives ──► the wait ends, t1 reads it, watches again
```

Every subagent has the tool. You do not call it yourself; ask for what you want watched:

```
Watch logs/server.log in the background and tell me about every ERROR as it appears.
```

The main agent starts a task for it (on the `fast` [model tier](../README.md#model-routing)), the subagent calls `watch`, and each finding reaches you through a [report](scratchpad.md#reports-to-the-main-agent) while the task keeps watching.

## The tool

`watch({ file | command, pattern?, ignore_case?, timeout?, every?, from_start? })`

| Parameter     | Meaning                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `file`        | A file to follow, like `tail -f`. Relative to the task's folder. Only lines written after the watch began count.                     |
| `command`     | Instead of `file`: a shell command that returns quickly, run every `every` seconds. For example `curl -sf localhost:3000/health`.    |
| `pattern`     | A JavaScript regular expression. A line that matches ends the wait. Without it: any new line, or any change of the command's output. |
| `ignore_case` | Match without regard to case.                                                                                                        |
| `timeout`     | Seconds to wait at most. Default 600, maximum 3600.                                                                                  |
| `every`       | With `command`: seconds between runs. Default 5.                                                                                     |
| `from_start`  | With `file`, on the first watch of it: also read the lines that are already there.                                                   |

The wait ends when:

- **A line matches.** The result holds the matching lines (at most 40 lines or 6000 characters; more are counted). Lines that arrive within 0.4 seconds of the first match come in the same result.
- **A command's output changes** (without `pattern`): its output or exit code differs from the first run. This covers "wait until the build is done" (`test -f dist/app.js`) and "wait until the server is up".
- **A message for the task arrives:** a steer from you or the main agent, or a scratchpad entry addressed to the task or written by you or the main agent. The task reads it and then watches again. Notes that other tasks write for everyone do not end the wait; the task gets them when the watch returns.
- **The time is up,** or the task is cancelled.

## Waiting for an answer

Without `file` and `command`, `watch` waits for nothing but a message. A subagent that asked something with [`ask_question`](scratchpad.md#questions) and has done everything that does not depend on the answer calls it to wait for the answer:

```
 t2 ──ask_question──► prepares what it can ──watch()──► waits, no model calls
                                                          │
 you answer ──► main agent ──task_steer──► t2 ────────────┘ the wait ends, t2 finishes with the answer
```

This is cheaper than finishing and being continued later: the task keeps its context, and the answer costs one model call instead of a new run. If no answer comes within the timeout (default 600 seconds), the task finishes and names the open question in its result; your answer then continues it. Subagents are told to use this wait only for an answer, and only once nothing else is left.

pi runs the tool calls of one model step side by side. A wait started in the same step as, say, a test run would begin before the test's result is in, and the subagent would learn only after the answer that its last command failed. So a wait for a message that shares its step with other calls (other than `scratchpad_write`) returns at once and asks the subagent to look at those results first. Models do this often; it costs one short model call. Following a file or a command is not affected.

## Nothing is missed

A second `watch` of the same file continues behind the last line the first one read. Lines written while the subagent was reporting a finding are therefore in the next result, and no line comes twice. The position is kept per task and file for as long as the task's session lives.

`watch` also handles what log files do in practice:

- The file does not exist yet: it waits for it and reads it from the first line.
- The file is truncated or replaced (log rotation): it reads the new content from the start and says so.
- A last line without a line break, such as a prompt `Continue? [y/N]`, counts as a line once nothing has followed it for two seconds.

## Cost

While `watch` waits, the subagent's model is not called. A model call happens when the watch returns: about two per finding (report it, watch again) and one per message that reaches the task. A task that polls instead pays a model call for every look, each carrying the whole conversation so far, or it blocks in a long shell loop where no message reaches it.

In a test run with real models, a watcher on a log reported each error line to the main agent within 3 seconds of the line being written, and took up a message sent to it mid-wait within 2 seconds. Repeat it with `npm run test:live:audit -- case2`.

## Limits

- `watch` reads a file or runs a command. It cannot attach to a terminal that another program owns. Send that program's output to a file (`npm run dev > dev.log 2>&1 &`) and watch the file.
- One run of `command` is stopped after 30 seconds. Use commands that return quickly.
- With `command` and a `pattern`, the whole output of each run is searched, so a line that stays in the output matches again on the next watch. Follow a file when you need each line once.
- An agent with a tool allowlist gets `watch` too, but it can only run a `command` if `bash` is on its list, and only follow a `file` if `read` or `bash` is.
- The main agent does not have the tool: it must stay free. It delegates the waiting.

## In SDK hosts

`createOffload()` adds the tool to every subagent. With your own `createSession`, add `watchExtension({ onMessage })` to the session; `onMessage` receives a function that ends a running watch, to be called when a message for that agent arrives. `watchFile()` and `watchCommand()` are exported for use without a model.
