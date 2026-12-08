# 67. Worktree removal recovers from handle holders before it asks the user

Status: accepted (2026-12-08; partially supersedes [ADR 0043](0043-actionable-blocked-worktree-cleanup.md)'s "the removal path changes nothing outside the worktree" and its process-only diagnosis)

## Context

ADR 0043 made a blocked cleanup visible and recoverable by hand. It did not make
blocked cleanups rare. On one development machine, 17 Agent Node worktrees
failed to remove in sixteen days, every one at `rename-worktree-to-staging`
(sixteen with os error 5, one with os error 32). The holders found by reading
the system handle table were of three kinds:

1. **Processes that had exited without finishing.** PowerShell processes with
   an exit code already set, still listed, still owning a handle on a folder in
   the worktree. `taskkill` does nothing to them: there is nothing left to end.
2. **Programs that only watch the folder.** Explorer parked on a subfolder, and
   a file watcher in another checkout of the same repository. They open folders
   with delete sharing, which permits deleting the folder but refuses renaming
   an ancestor.
3. **Programs running inside the folder.** The only kind ADR 0043's diagnosis
   could see, and none of the 17.

So the diagnosis listed nothing, **End process** had no target, and the only
recovery was a reboot. Staging by rename is the cause for the second kind: the
rename exists so a removal either happens whole or not at all, and that
guarantee is what a delete-sharing handle refuses.

## Decision

**The drain recovers what it can prove is safe, in the services layer
(`remove_recovering`), before the failure is recorded.** A staged removal that
fails is followed by two recoveries:

- **Close handles left by exited processes.** A process counts as exited only
  when the operating system reports an exit code for it. Its handles inside the
  worktree are closed on its behalf and the staged removal is tried again.
  Nothing that is still running is affected.
- **Delete in place when the whole tree permits it.** The assessment
  (`assess_in_place_removal`) passes only when no process lives in the worktree,
  the handle table could be read and shows at least one holder, and every file
  and folder in the tree can be opened for deletion. Then the folder is deleted
  where it stands, without the rename.

  The proof is the walk over the tree, not the handle list. Windows refuses a
  delete when the entry cannot be opened for deletion, so opening each entry
  that way tests the delete itself, including for handles the scan could not
  examine. The scan routinely misses some: a busy pipe in an unrelated program
  does not answer, and one such handle marks the scan incomplete. An incomplete
  scan is therefore reported but does not decide safety; the handle list only
  names the holders for the log and shows that a holder exists. Links and
  junctions are probed themselves and not followed, as the delete does not
  follow them.

A process that is running and that lives in the worktree, an entry that cannot
be opened for deletion, a folder that cannot be listed, an unreadable handle
table, or a failure with no visible holder all leave the removal blocked exactly as ADR 0043 describes. The drain ends no
process and closes no handle of a running program.

**A delete in place is resumable, not atomic.** It writes a sibling marker,
`<path>.removing-in-place`, before the first deletion; the marker records the
repository and branch the removal still owes. Any later removal of that path
finds the marker and finishes the job, including the git admin entry and the
branch. **Keep worktree** on such an entry reports that part of the folder is
already gone instead of claiming it was kept. This is the accepted cost: once a
delete in place starts, the worktree cannot be restored.

**Recovery is throttled.** Reading the handle table is a whole-system read, so
the drain examines a blocked entry on its first three attempts and every sixth
after that (`recovery_due`). A manual retry always examines.

**The diagnosis reads handles, not only processes.** One row per process, with
how it holds the folder (living in it, started from it, or only holding it
open), how many handles it has there, whether it has already exited, and the
recovery that fits: end a process that lives in the worktree, release the
handles of one that only looks into it.

**The dialog offers both fallbacks, each behind a confirmation.** **Release
handles** closes one program's handles inside the worktree and leaves it
running (`release_worktree_cleanup_handles`). **End process** is unchanged.
**Force remove** diagnoses afresh, lists what will be ended and what will only
be released, and applies all of it after one confirmation. Both commands read
the holders again and refuse a process that is not holding that worktree.

## Consequences

- The three holders seen in the field clear without user action; a worktree
  still listed as blocked is held by something that is running.
- Closing another program's handle is intrusive. It is automatic only for a
  process with an exit code, and a user action for everything else.
- Reading the handle table can stall on a pipe handle. A supervised worker
  resolves names, cancels a stalled read, and abandons one that does not
  cancel. A handle abandoned once is skipped by later scans, and both an
  abandoned and a skipped handle mark the scan incomplete.
- The tree walk opens every entry once before a delete in place, which costs
  about as much again as the delete. It runs only after the staged removal has
  failed and only on the attempts `recovery_due` allows.
- An entry can gain a non-sharing handle between the walk and the delete. The
  delete then stops part-way and the marker lets a later attempt finish it.
- Why PowerShell processes stay listed after exiting is not known. This record
  treats it as a condition to recover from. Test fixtures that start long-lived
  helpers now start them outside the checkout, which removes the instances this
  repository's own tests created.
