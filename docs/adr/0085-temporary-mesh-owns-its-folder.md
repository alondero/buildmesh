# 85. A Temporary Mesh owns its folder, and only discard deletes it

Status: accepted (2026-12-23)

## Context

Trying one prompt needed a folder, a mesh and a spawn, and afterwards a mesh
delete and a manual folder delete. That is too much work for something that is
usually thrown away.

Buildmesh had never deleted a mesh's folder. A throwaway mesh has to, so the
rule for when it may needs to be narrow.

## Decision

A **Temporary Mesh** is a normal mesh row with `meshes.temporary = 1`, over a
folder Buildmesh creates. Everything that works on a mesh works on it.

- **Two conditions gate the delete.** The row is flagged temporary, and the
  folder is a direct child of `~/buildmesh-temporary`. Otherwise the discard
  fails and nothing is deleted. It also fails while another mesh uses a folder
  inside this one.
- **The folder goes before the row.** Launches of the mesh's nodes are
  blocked, an agent that is still starting is waited for, agents and Build/Run
  processes are killed, nodes are closed, the folder is removed with the
  rename-first removal worktrees use, and then the row is deleted. A blocked
  removal leaves the mesh visible, so no folder is orphaned unseen.
- **Keep clears the flag and moves nothing.** Harness sessions are keyed by
  working directory, so moving the folder would break resume.
- **The folder is its own Git repository, with worktrees off.** Without one, a
  home folder that is itself a repository (dotfiles) would own the agent's
  files, and the change views would have nothing to compare. There is no commit
  to cut a worktree from.
- **Nothing expires.** Buildmesh does not discard on exit, on a timer or when
  the last agent closes. A temporary clone is the exception
  ([ADR 0086](0086-temporary-clone-is-discarded-with-its-last-agent.md)).

## Alternatives

**The operating system's temporary directory** was rejected: the system may
clear it while the mesh is still wanted, and Keep would leave a project there.

**The app-data directory** was rejected: on macOS its path contains a space,
which breaks some build tools, and removing app data on uninstall would take
kept projects with it.

**A node without a mesh** was rejected: every node surface resolves its scope,
path and provider through a mesh.

**Finding leftovers with a startup sweep** was rejected: a folder without a row
can belong to a kept mesh that was later deleted, whose files must survive.

## Consequences

- The development and stable profiles share the root. Folder names are claimed
  atomically, and each profile deletes only folders its own rows name.
- A kept project stays under `buildmesh-temporary` until the user moves it.
- Restoring a state snapshot can bring back a temporary mesh whose folder is
  gone. Discarding it succeeds.
- The mobile clients show a Temporary Mesh as a regular one.

## Verification

`src-tauri/src/services/temporary_mesh_tests.rs` covers the delete conditions,
retry and Keep. `tests/unit/temporary-mesh.test.tsx` covers the start, rollback,
discard and keep flows. The user procedure is in the
[user guide](../user-guide.md#try-something-in-a-temporary-mesh).
