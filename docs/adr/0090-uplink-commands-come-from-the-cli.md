# ADR 0090: Uplink commands come from the agent's CLI

Status: accepted (2027-01-02)

## Context

An [Uplink](0089-uplink-projects-the-transcript.md) had no way to discover the
commands and skills a terminal offers at `/`. CLIs name them differently,
change them between releases and add the person's own. Some commands open a
picker or print a report, and no transcript records either.

## Decision

- **Buildmesh keeps no command list.** An adapter says how to ask its CLI, or
  which folders that CLI reads. The answer carries the text to insert.
- **The CLI is asked only where asking is free**: no model call, no session, no
  hook. Claude Code and Codex can be.
- **A command Buildmesh does not know is still sent.**
- **The live terminal appears inside the Uplink for a command that may need it**,
  and leaves when the conversation moves on.

## Alternatives

**A table of commands per harness** goes stale with each release and misses the
person's own.

**ACP** lists commands for several harnesses, but only after it creates a
session. Buildmesh's session discovery could take that session for the node's
own. Grok, MiniMax and Kimi Code also refused to answer without a login.

**Reading the menu off the terminal screen** depends on width, theme and redraws,
as in [ADR 0054](0054-node-glance-on-demand.md).

**Drawing each picker natively** would need one screen per command per harness.

## Consequences

- A new harness gets its skills from a list of folders in its adapter.
- Folder lists follow each vendor's documentation and can fall behind it. The
  terminal's own menu is the last row for a harness that reports its menu key.
- `codex app-server` is marked experimental. The weekly CLI drift check watches
  for it, and the folders take over if it fails.
