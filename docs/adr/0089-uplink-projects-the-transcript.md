# ADR 0089: The Uplink projects the transcript and never replaces the terminal

Status: accepted (2027-01-02)

## Context

Terminals are hard to read on a phone, differ between harnesses and put off new
users. Buildmesh supports seventeen harnesses, and each vendor's structured
protocol covers only its own. [Issue #3552](https://github.com/alondero/buildmesh/issues/3552)
asks for one view that looks the same whichever agent is behind it.

## Decision

- **The PTY stays the way every agent runs.** The Uplink reads the harness's own
  transcript through the existing `TranscriptReader` seam and writes through the
  existing prompt delivery. Turning it off changes nothing about the agent.
- **It is called an Uplink.** Relay covers every Mesh and the Mesh Channel one
  Mesh. An Uplink is the direct line to one Agent Node.
- **A capability gates it.** `structured_chat` is `none`, `projected` or
  `native`, and defaults to `none`.
- **The desktop opens in the terminal until the person picks the Uplink. Phones
  open in the Uplink.** Logins and trust prompts happen in the terminal before a
  transcript exists, and a desktop shows a terminal well.
- **A projection that falls behind says so in the pane**, with a way to the
  terminal. It is not a modal, a sidebar badge or a notification, and it blocks
  nothing.
- **Permissions are answered with the terminal's own keys. Answers to questions
  are only drafted.** Harnesses agree on the first and not on the second.

## Alternatives

**Vendor SDKs or ACP per harness** were rejected as the base: they cover some
harnesses, move the process out of the terminal, and would make the view a
condition of running. The `native` tier leaves room for one where it is better.

**Parsing the rendered terminal** was rejected, as in
[ADR 0054](0054-node-glance-on-demand.md): it depends on width, theme and
redraws.

**Opening every desktop node in the Uplink** was rejected for now, because a new
harness's first screen is often a login.

## Consequences

- A harness gets an Uplink from a transcript reader and one line in its adapter.
- What the harness does not record is not shown. One that saves a turn at its end
  shows nothing new until then.
- The Kotlin client repeats the merge and wording rules. Shared fixtures pin the
  wire shape.
- Rewinding to a turn waits for per-turn snapshots
  ([issue #3373](https://github.com/alondero/buildmesh/issues/3373)).
