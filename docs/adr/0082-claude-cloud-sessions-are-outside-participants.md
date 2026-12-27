# 82. Claude cloud sessions are outside participants, driven through the user's own CLI

Status: accepted (2026-12-21)

## Context

People run Claude Code sessions in Anthropic's cloud and want to start them,
work in them and have Circuits react to them without leaving Buildmesh. A
cloud session differs from every other harness. The agent runs on another
machine, so Buildmesh sees no hook, transcript, worktree or result file. Its
only durable output here is a pull request on GitHub.

Three routes were rejected:

- **Embedding claude.ai in a window.** The page tells Circuits nothing, and
  Claude's site does not allow itself to be framed.
- **Calling claude.ai's own endpoints with the user's sign-in.** Those
  endpoints are not a public API, and Anthropic's terms do not let another
  product offer Claude.ai login or reuse its credentials.
- **Starting sessions from a scheduled-task token.** It needs a second stored
  secret, and every run is a new session that cannot be continued.

## Decision

**Buildmesh runs the user's own unmodified `claude` CLI and reads GitHub.** It
never reads or stores a Claude credential and calls no claude.ai endpoint.

1. **Claude Cloud is a harness.** A node runs `claude --cloud=<task>`, or
   `--cloud=<session id>` to reopen a session. Its descriptor sets
   `remote_session`, which means: a Root Node, no worktree, no turn signal, no
   result file, no automatic resume, and **Suspended** when the local process
   ends, because the session itself continues. Provider routes and API keys are
   removed from its environment. A prompt is dropped on reopen, since a second
   `--cloud` value would start another session.
2. **A pull request head is the signal.** The Cloud Session PR trigger starts
   one run for each pushed head of a non-draft pull request in the Mesh's own
   repository. The branch must start with `claude/`, or belong to a session
   open in this Mesh, and the description or a commit must carry the session's
   link. A fork never counts: anyone can paste a link into one. A branch that a
   local node opened from the same pull request, or named its worktree after, does
   not count until that node is archived.
3. **A round is a run, not a loop.** Waiting inside a run would mean waiting on
   a turn Buildmesh cannot see. The next push starts the next run instead. The
   run ledger (`cloud-pr:<number>:<sha>`) is the only memory, so a restart
   repeats nothing. If the head moves during a review, the run records the commit
   the verdict was checked against, and that commit is not reviewed again. One run per pull request is live at a time, a head must
   stay unchanged for 100 seconds first, and the trigger's round limit (3 by
   default, 10 at most) bounds the total.
4. **Feedback goes through the documented follow-up.** The message action runs
   `claude --print --cloud <id> --output-format json`. An error that
   [Claude's documentation](https://code.claude.com/docs/en/claude-code-on-the-web)
   lists for a message that was not sent, such as a missing sign-in, routes the
   Failed outcome with its reason, and so does a CLI that did not start. The
   match is on how the line begins, not on a word inside it. Any other failure is
   unknown: it stops for a person and is never sent again. The message only points at the review
   on the pull request, so no report text crosses a command line.
5. **A person merges.** The cloud session is told not to, and the blueprint has
   no merge step.

The author check that guards other GitHub triggers applies unchanged: a pull
request by someone without push access waits for approval.

## Consequences

- A reviewed pull request costs local agent usage for the reviewer and cloud
  usage for each round of fixes. The round limit is the control.
- Buildmesh cannot show whether a cloud agent is working or asking a question.
  The node's terminal is the place to look.
- A session whose branch has another name, and that no node here opened, is not
  detected. Neither is a pull request with no session link. GitHub lists at most
  250 commits of a pull request, so one that long needs the link in its
  description; the poll logs it and skips it rather than guessing.
- A run whose stored context cannot be read holds back the next round of its
  pull request, with a warning in the log.
- `claude --cloud` without a task is an error on accounts that Anthropic has not
  enabled for attaching, so the harness declares `requires_initial_prompt`: the
  node pane asks for the task, and the spawn seam and the phone's create route
  refuse a launch without one. On those accounts a new session prints its link and
  exits, and `--cloud=<session id>` is refused, so a suspended node also links to
  its claude.ai page.
- The harness depends on CLI behavior. The argument forms were checked against
  Claude Code 2.1.358 without starting a session. The JSON reply and the
  errors follow the documentation, which does not say what a new session prints. Creating and attaching to a
  real session, delivering a real follow-up, and Windows and WSL have not been
  exercised. The first live run should confirm that the CLI prints the session
  link the node captures.
