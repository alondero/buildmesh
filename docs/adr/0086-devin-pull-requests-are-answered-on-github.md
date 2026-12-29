# 86. Devin pull requests are answered on GitHub

Status: accepted (2026-12-29)

Extends [ADR 0082](0082-claude-cloud-sessions-are-outside-participants.md) to a
second cloud agent.

## Context

Devin sessions on app.devin.ai also end in a pull request, so the Cloud Session
PR trigger can review them. ADR 0082 sends feedback through the user's `claude`
CLI. For Devin, the documented way to message a session from outside is an API
that needs a service-user key, which would be another stored secret. Devin also
[answers comments on its own pull requests](https://docs.devin.ai/integrations/gh)
until the session is archived.

## Decision

1. **One trigger, every provider, no switch.** The trigger watches for Claude and
   Devin pull requests. Devin is recognized from the pull request list the poll
   already reads, so a repository without Devin makes no extra request and starts
   no run. A switch would save nothing.
2. **Recognition.** A non-draft pull request in the Mesh's own repository is
   Devin's when its author is `devin-ai-integration[bot]`, or when its branch
   starts with `devin/` and its description links to an `app.devin.ai` session.
   The second form covers pull requests opened under a person's name. A Devin
   Review badge is not a session link.
3. **Feedback is a pull request comment**, posted with the user's GitHub sign-in.
   A rejected request routes the Failed outcome. A dropped connection or a server
   error is unknown, waits for a person and is never sent again.
4. **Devin's App is trusted as an author.** The collaborator lookup is about
   people, and GitHub reserves `[bot]` logins for Apps. The branch is in this
   repository, not in a fork. A pull request opened under a person's name still
   gets the collaborator check.

Rounds, settling and the run ledger are unchanged.

## Consequences

- Anyone who can start Devin on the repository can start a local review.
- Existing cloud review circuits start covering Devin without being edited.
- Devin may start on the reviewer's findings before the comment arrives. The
  comment still states the round and says not to merge.
- GitHub accepts a comment on an archived session's pull request, so Buildmesh
  reports it as sent although Devin will not answer.
- The markers come from public pull requests, not from a documented contract, and
  Devin's documentation was read only through search results. A
  live round with a real Devin session has not been exercised.
- Devin sessions cannot be started or opened as Agent Nodes. The local Devin CLI
  is a separate harness.
