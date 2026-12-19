# Security policy

## Supported versions

Security fixes go into the latest release.

## Reporting a vulnerability

Do not open a public issue. Use [GitHub's private vulnerability reporting](https://github.com/JohnnyTheTank/pi-offload/security/advisories/new) instead. Include what is affected, how to reproduce it, and the impact you expect. You will get an answer within a week.

## What pi-offload does and does not protect

pi-offload starts more agents with the same permissions as your main agent. Keep this in mind:

- Subagents can run commands, read and write files, and use every extension and MCP server the main agent can. They are not sandboxed.
- Worktree isolation separates git changes. It does not restrict processes or file access.
- Project-level config, agent files, extensions and MCP servers are loaded only in projects you trusted in pi.
- Saved subagent sessions (`~/.pi/agent/offload/sessions/`) contain everything the subagents read and wrote. Set `persistSessions: false` if that is a concern, or lower `sessionRetentionDays`.
