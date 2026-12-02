# ADR 0063: Bound the changed-file reads by a window, not by degradation

Status: accepted

## Context

A changed-file read — `node_changed_files` for the Agent Node change set and
`get_git_status` for the working-tree status — counted the lines of every
file it listed. Counting a file's lines is a content patch over that file's
content, so the cost is linear in the changeset at roughly 3 ms per file.

Measured on a synthetic 20,200-file changeset (20,000 untracked plus 200
modified files), the read took 63 seconds and returned 1.65 MB of JSON. The
frontend refetched that read on a two-second window while the agent kept
writing, so one agent turn could saturate the blocking git worker for
minutes.

The measurement that decided the shape of the fix: enumerating the same
changeset's paths and statuses cost 79 ms, rename detection added 9 ms, and
`show_untracked_content` cost nothing measurable. The cost sat in the
per-file content patch. `Diff::foreach` measured no faster than the index
walk — 11.2 s against 10.9 s on a 6,000-delta rename-shaped changeset —
because the patch is generated either way. So the fix bounds the counting
rather than changing how the diff is built.

## Decision

1. **The read enumerates every changed file and counts a bounded window of
   them.** `git::state::MAX_CHANGED_FILES` is 1,000. The delta walk
   (`git::status_stats::delta_entries`) takes every delta's path and status;
   the counting walk (`git::status_stats::counts_for_paths`) touches only the
   deltas inside the window.
2. **A reported count is exact.** The counts come from
   `git::status_stats::delta_counts`, the implementation the unbounded read
   already used. A file inside the window carries its true line counts; a
   file outside it carries no count rather than an approximate one.
3. **The response carries the true total and a summary over the whole
   changeset.** The wire shape is `ChangedFileList` — `files`, `total`,
   `summary` — where `total` is the number of changed files and `summary`
   folds over every changed file rather than over the window.
4. **A surface that shows a window says so.** The Probe's Agent Changes list
   renders "Showing N of M files changed", the FileTree's Changed Files
   section renders "Showing the first N of M changed files." with an N/M
   badge, the Agent Node's diff drawer renders "Showing N of M", the
   FileTree's status list and the worktree-close dialog say so as well, and
   the mobile Changes screen renders "Showing the first N of M changed
   files.". The aggregate `+/−` total is hidden when the list is truncated:
   a partial sum presented as the whole is a wrong number.
5. **The refetch window scales with the cost of the read.**
   `pathInvalidatedCache` gained a `refetchIntervalFor` option, and the
   changed-file clients pass `changedFilesRefetchInterval`: 2 s below a 1 s
   read, 15 s below a 10 s read, 60 s above it. The bound's own 20,000-file
   read takes about 2.1 s, so it lands in the 15 s window. The imperative
   `refresh()` does not consult the window, because the caller asked for that
   read.
6. **The mobile route keeps its array body.** `GET /api/agents/{id}/git/status`
   still serialises an array — the React Native and Kotlin clients parse
   `it.objects()` and read a numeric `additions` — and reports the
   truncation in the `X-Buildmesh-Changed-Files-Total` and
   `X-Buildmesh-Changed-Files-Truncated` headers. The React Native client
   reads them and discloses the window; the Android client does not read
   response headers at all, so its gap is documented in the owner doc rather
   than fixed by a change that could not be built here.

## Alternatives and consequences

- **Report no line counts at all.** Rejected: the per-row `+/−` is what the
  changed-files surfaces exist for, and dropping it would change the
  small-changeset behaviour the issue asks to preserve.
- **Estimate the counts** by sampling files and extrapolating. Rejected: an
  estimated count is a wrong number presented as a real one.
- **Keep the unbounded read and slow the refetch.** Rejected: the read is
  itself the cost, and a 63-second read occupies the blocking git worker
  however rarely it is issued.
- **Drop rename detection** by using `RenameDetection::Separate`. Rejected:
  the measurement put rename detection at 9 ms on a 6,000-delta changeset,
  and dropping it would change the small-changeset rename display.
- **Read the diff without `show_untracked_content`.** Rejected: an untracked
  file's lines would stop counting as additions, and the two changed-file
  views would then disagree about it.
- **Paginate the list.** Rejected: the callers want a summary over the whole
  changeset, not a page cursor.

The consequences: a 20,000-file changeset reads in 2.08 s
(`CHANGED_FILES_BENCH files=20000 rows=1000 total=20000 elapsed_ms=2075.3`)
instead of 63 s, with a bounded payload. The benchmark asserts an absolute
5 s ceiling on that read, so the budget is enforced rather than described;
it is `#[ignore]`d, so the lanes that always run enforce the window bound
(1,000 rows, exact counts, the true total) rather than the wall clock. The
`summary` field follows the policy of the read that produced it — the status
policy for `get_git_status`, the change-set policy for
`node_changed_files` — and the doc comments on the affected items are the
base's wording, restored verbatim because ADR 0061 forbids new comment text
in a changed file. The whole-state read (`RepoState`)
is gone; the two bounded reads `git::state::status_at` and
`git::state::changed_file_list_at` are the API. A file outside the window
carries no line count, and the single-file diff read covers any one of them
on demand. The 64 KiB `simple_counts` threshold still sends small files to
the native patch, which costs about 3 ms each; a cheaper exact path for a
changeset of many small files is a follow-up.

## Links

- [Git query cache: bounded changed-file reads](../development/git-query-cache.md#bounded-changed-file-reads)
