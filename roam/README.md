# Offload

Background subagents for Pi Roam. The agent hands work to tasks and stays free to talk to you. Each task is a subagent
with its own conversation, and it reports when it is done.

It is [pi-offload](https://github.com/JohnnyTheTank/pi-offload) on Pi Roam's durable sessions: a task goes on where it
was after a restart of the app.

## What it adds

The main agent gets these tools:

| Tool | What it does |
|---|---|
| `delegate` | Starts a task in the background, or queues it. |
| `task_status` | Lists the tasks, or shows one with its result and log. |
| `task_steer` | Sends a message to a running task, or continues a finished one. |
| `task_cancel` | Stops one task, or all. |
| `scratchpad_write`, `scratchpad_read` | Notes shared by all tasks and the main agent. |

A task has the tools of the main agent, except those above that start and steer tasks. It also gets:

| Tool | What it does |
|---|---|
| `watch` | Waits for a line in a file, a command's output or a message, without model calls. |
| `ask_question` | Asks you a question and goes on with the rest. |

A task can also have:

- **A check** (`verify`). A shell command runs when the task says it is done. If it fails, the task fixes it.
- **A git worktree of its own** (`isolation: "worktree"`), so tasks do not edit the same files.
- **A model tier**: `fast`, `standard` or `strong`. You choose the models in the settings.
- **An agent**: `scout` looks around and cannot edit, `reviewer` reviews, `worker` makes one small change. Without one,
  the task can do what the main agent can.

Tasks show up in the session's list of subagents. Open one to read along or to write to it.

## Install

Pi Roam 1.10 or newer. The package is not on npm yet, so build it from the repository:

```bash
git clone https://github.com/JohnnyTheTank/pi-offload.git
cd pi-offload
npm install
npm run build:roam
```

Then add the folder `pi-offload/roam` as a plugin source: in the app under the plugins' settings, or with
`pi-roam plugin install <path>/pi-offload/roam`.

Pi Roam has subagents of its own. Turn them off (*Agent tools → Subagents* in the list
of all things, the first switch), so the agent has one way to delegate.
Nothing breaks if both are on, but the agent then has to choose.

## Settings

*Agent tools → Offload* in the list of all things. They hold for every session; add another Offload to a project for
settings of its own.

| Setting | Default | |
|---|---|---|
| Start and steer background tasks | on | Off: no new tasks. Running ones go on. |
| Tasks at once | 4 | More wait in the queue. |
| Time limit per run | none | Then the task is asked to wrap up, and stopped two minutes later. |
| Models | the agent's own | One for each tier. |

## Limits

- Of the finished tasks, the last eight keep their worktree. After that it is removed: open changes are committed first, and
  the branch stays if it has commits. A task that goes on gets its worktree back.
- It has pi-offload's built-in agents. Agent files (`.pi/agents`) are not read.
- Pausing and reordering the queue is only in pi-offload for pi's SDK.
- A command that runs when the app stops is cut off. The task sees that and decides what to do.
