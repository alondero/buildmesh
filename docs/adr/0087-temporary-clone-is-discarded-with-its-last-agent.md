# 86. A temporary clone is discarded when its last agent closes

Status: accepted (2026-12-29)

## Context

A one-off contribution to someone else's repository needs a clone, a mesh and an
agent, and none of them afterwards. A Temporary Mesh
([ADR 0085](0085-temporary-mesh-owns-its-folder.md)) already owns and deletes its
folder, but it starts empty and never expires.

A scratch folder has no other copy, so it must wait for an explicit discard. A
clone is different: once its commits are on a remote, the folder is only a copy.

## Decision

A **temporary clone** is a Temporary Mesh made by cloning a GitHub repository. Its
row also has `meshes.discard_on_close = 1`.

- **Closing the last agent is the "done" signal.** A finished turn is not: the
  user may still want to reply.
- **It is deleted without a prompt only when Git shows no work at risk.** That
  means no uncommitted or untracked file in any checkout, no stash, and no commit
  on a local branch or a checkout's HEAD that is missing from every
  remote-tracking ref. The same applies to each submodule of the current
  checkouts. The agent must also not be mid-turn or waiting for an answer.
- **Otherwise the user chooses:** cancel, close the agent and keep the clone, or
  delete the clone. Work that cannot be read counts as work at risk.
- **The agent and its Build/Run are stopped and the clone checked again before a
  silent delete**, so something written after the first check is found.
- **The delete is the ADR 0085 discard**, with its folder conditions unchanged.
- **Worktrees are off.** The clone is already isolated, and it is meant for one
  task.

## Alternatives

**Applying this to every Temporary Mesh** was rejected: closing the last agent of
a scratch mesh would then delete the only copy or prompt every time.

**Deleting when the pull request merges** was rejected: it needs polling, and many
one-off clones never get a pull request.

**Discarding in the backend's close path** was rejected: Circuits and the mobile
clients close nodes too, and neither can show the prompt.

## Consequences

- Only the desktop app discards on close. After a close from the phone, the clone
  stays in the sidebar until the user discards it there.
- Files that Git ignores, such as build output or a local `.env`, are deleted
  without a prompt.
- A commit that only a tag reaches is deleted without a prompt: a clone cannot
  tell a local tag from one the remote has.
- Unpushed commits in a submodule that no checkout still lists, for example after
  `git rm`, are deleted without a prompt.
- A page card is an Agent Node too, so an open one keeps the clone after the last
  agent closes, and closing it deletes the clone. Closing two last agents at the
  same moment can leave the clone in the sidebar.
- A commit pushed by URL updates no remote-tracking ref, so the user is asked.
- If Buildmesh exits during a clone, the partial folder stays in
  `~/buildmesh-temporary` with no mesh.
- Buildmesh does not create a fork. The agent or the user does that when the
  repository does not accept their pushes.

## Verification

`src-tauri/src/services/temporary_mesh_tests.rs` covers the clone and each kind of
work at risk against a local origin. `tests/unit/temporary-clone.test.tsx` covers
the start and close flows. The user procedure is in the
[user guide](../user-guide.md#contribute-to-a-repository-with-a-temporary-clone).
