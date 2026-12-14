# ADR 0072: Bound large-file diffs behind an explicit load

Status: accepted

## Context

A per-file diff read loaded both sides whole, ran the line differ
(`difference_rs`, whose LCS table is quadratic in line count), allocated a
`DiffLine` per line, and ran a per-line syntect pass — with cancellation
polled only at file and hunk boundaries. The renderer then mounted every
row of every hunk the response carried.

Measured before the bound (ignored bench
`diff::engine::tests::bench_large_file_default_reads`, 1 MiB of short
lines changed at the end): 15.7 s elapsed and a 3.2 GB process-lifetime
peak private-byte figure for one file. A generated lockfile commits that
shape routinely, and a caller switching files could not interrupt the
single-file computation that dominated the read.

## Decision

1. **The default read bounds each file twice.** Combined old+new size over
   2 MiB (`engine::MAX_DIFF_COMBINED_BYTES`), or combined lines over 20,000
   (`MAX_DIFF_COMBINED_LINES`; bytes alone do not bound the quadratic
   differ), flags the file `large` on the wire (`FileDiff.large` with
   `old_bytes`/`new_bytes`) with no hunks. The byte bound is decided from
   metadata before any working-tree read; an oversized file's
   binary-vs-large verdict comes from an 8 KiB prefix sniff. Within the
   byte bound the file is read once and the line bound applied before
   diffing.
2. **Complete content stays one explicit action away.** The per-file reads
   (`diff_node_file_against_base`, `diff_file_against_head`, `diff_files`)
   take `include_large_files`; the mobile route carries it as
   `?include_large=1`. The desktop and mobile-web diff views show the
   sizes and a "Load full diff" button; a failed load surfaces inline with
   a retry, and a successful load is sticky across the overlay's live
   refreshes. The whole-change-set read never includes large files.
3. **Cancellation polls inside the highlight pass.** `build_hunk_with`
   threads the node's cancel token into the per-line syntect pass (every
   128 lines, first line included), so one huge hunk stops promptly. The
   line differ itself is a single library call and cannot be interrupted;
   the bounds above are what keep that call small on the default read.
4. **The counts-only read discloses its exclusions.**
   `diff_counts_against_base` skips oversized files instead of diffing
   them and reports them in `DiffCounts.large_files`; the turn-finished
   banner appends the exclusion count to its totals.
5. **The renderer reveals rows incrementally.** Unified and split hunks
   mount the first 200 rows (files: the first 20 hunks); scrolling near
   the mounted end or pressing the labelled reveal button mounts the next
   window. Mounted rows stay mounted, so selection, copy and find work
   over everything revealed. Diffs at or under the windows render exactly
   as before.

Measured after the bound, same bench, default reads: 1 MiB in 0.15 ms
with a 233-byte payload, 10 MiB in 0.16 ms / 235 bytes, 100 MiB in
0.16 ms / 237 bytes, zero hunk/highlight work in all three.

## Alternatives and consequences

- **Windowed/lazy paging inside a file** (return the first N hunks, fetch
  more by offset). Rejected for now: hunk identity is only stable while
  the file is unchanged, the merge/offset bookkeeping would ride on every
  client, and the explicit all-or-nothing load matches how the overlay
  already fetches one file at a time.
- **A better differ** (Myers instead of LCS). Rejected here: it is a
  dependency and behaviour change of its own; the bound makes the default
  path safe without it. The explicit load still runs the LCS, so loading
  an extreme file remains expensive by the user's own action.
- **Absolute scroll virtualization** (unmounting off-screen rows).
  Rejected: the diff body lives in nested scroll containers with sticky
  card headers, and unmounting breaks text selection and find across
  rows. Cumulative reveal bounds the initial DOM without those costs;
  the Android client already renders through a lazy list.
- **Silently truncating oversized files.** Rejected: a truncated diff
  presented as complete is a wrong diff. `large` is explicit on the wire,
  the sizes are shown, and the counts read discloses its exclusions.

Residuals: the baseline side of an oversized file is still collected by
the git plan before the bound is checked, and the forced load of an
extreme file still pays the whole-file LCS. Both are follow-ups, not
regressions: neither is worse than the pre-bound behaviour.
