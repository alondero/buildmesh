# Git query cache: freshness and retention

Status: current

The frontend's Git reads (`git status`, `git summary`, branch status, mesh
health, open PR, changed files, the branch/worktree prune read) run through one
primitive, `src/lib/pathInvalidatedCache.ts`. Every hook client is a
module-level singleton built by `createPathKeyedCache` (key is a repo path) or
`createDualKeyCache` (key is an entity id such as `nodeId`/`meshId`), and
React glue in `src/hooks/usePathInvalidatedQuery.ts` reads through
`client.read` / `client.refresh`. The Repository destination's prune read is
the mesh-keyed client in `src/lib/gitPruneInfo.ts`, read through
`src/hooks/useGitPruneInfo.ts`.

That shared singleton is process-lifetime state. This document is the
contract for how much of it buildmesh keeps, and for how fresh a value read
out of it is allowed to be.

The Repository destination's prune read is deliberately snapshot-oriented:
`useGitPruneInfo` passes `null` as the dual-key subscription path, so it uses
the shared cache and explicit `refresh()` after its own writes, but does not
refetch on `GIT_CHANGED`. Active agents emit that event continuously for edits
under the mesh's worktrees; re-running the full branch/worktree scan on every
freshness window kept the cleanup list refreshing and its selection controls
disabled. The user drives that list through mount, manual Refresh, and the
destination's own mutation flows. The "uncommitted changes" label on its
worktree rows is a second read, made once for all selectable worktrees after
the list arrives; it follows the same refresh rule as the list.

## Sidebar batch fan-in and backend topology cache

Branch-status and mesh-health freshness still belong to the path-keyed cache
clients below. `src/lib/meshGitStateBatch.ts` sits underneath those clients
and owns only IPC fan-in: reads requested in the same JavaScript turn are
coalesced into one `get_mesh_git_state_batch` call, then distributed back to
the row that asked. Duplicate keys share one in-flight row. The batch wire
carries per-row `error` values so one missing repository or mesh cannot fail
its siblings; a malformed or legacy batch response degrades to the original
per-row commands rather than subtracting Git state from the sidebar.

The batch command computes duplicate lexical key spellings once while returning
one row for every requested key spelling, because those spellings remain
distinct cache keys in the frontend. Rows are computed on independent worker
threads and streamed over the command's row channel as each one finishes, so a
slow repository does not hold back unrelated rows; the final response remains
the complete batch for legacy-type consumers and missing-row checks. Per-row
`null` and error semantics are the same as the individual commands. Its
injectable `TopologyCache` memoizes ahead/behind graph walks keyed by commit
object IDs only when the repository has no shallow, graft, or replace-ref
state; those mutable topology inputs always bypass the cache. Mutable facts —
HEAD, refs, dirty state, upstream configuration, and worktree metadata — are
read fresh on every query, so focus refreshes and external Git operations do
not depend on a time-based backend cache for correctness. The base-branch-holder
scan reads each linked worktree's administrative HEAD metadata first and
falls back to opening that one worktree only when the metadata is missing or
malformed; it no longer opens every linked worktree repository for every
mesh-health refresh.

The health rows also share one agent-node list and one repository-identity
cache for the duration of a batch (`git::project::RepositoryBatch`, issue
#3140). The first worker that needs the node list fetches it, and the cache
opens a distinct path spelling once to read that path's repository identity
and working root, however many requested meshes match nodes through it. The
cache is dropped when the batch ends, so the next refresh re-reads both.

## Three independent clocks

A key's freshness is not one setting. Three distinct mechanisms, often with
very different values, decide what a caller sees:

| Mechanism | Option | Question it answers |
|---|---|---|
| Refetch-rate window | `minRefetchIntervalMs` | While a key is **watched**, how often may a `GIT_CHANGED` burst trigger a full-repo walk? Bounds the steady-state load while an agent streams edits. |
| Inactive-entry TTL | `inactiveEntryTtlMs` (default 5 min) | A key with **no subscriber** — how long may its cached value still be served on a revisit? |
| Inactive-entry cap | `maxInactiveEntries` (default 200) | How many keys with no subscriber may this client retain at all? |

The rate window is *not* a freshness guarantee. It bounds how often an
invalidating event may be honoured; the value it serves afterwards is a
freshness question, which is the TTL's job.

The rate window may also be **adaptive**. A client can pass
`refetchIntervalFor` — a function of the last read's duration and the cached
value — and the primitive uses its answer in place of `minRefetchIntervalMs`.
A fixed window is right for a small repository and wrong for a large one: a
read that took seconds must not be re-armed two seconds later, or each read
overlaps the next and a git worker stays saturated. The changed-file
clients use the duration; see
[Bounded changed-file reads](#bounded-changed-file-reads). The window applies
to the bus-driven path only: the primitive's imperative `refresh()` reads
the value without consulting it.

### Permanent-negative open-PR lookups

`get_open_pr_for_node` returns an `OpenPrLookup` rather than a bare optional
PR. Its `remote_state` distinguishes a GitHub-capable `origin` from the two
stable local negatives — no `origin` and a non-GitHub `origin` — and from
`unknown`, which covers states the lookup cannot classify (for example an
unreadable repository or an archived node). `useOpenPr` keeps the normal
one-minute bus-driven window for GitHub-capable and unknown states, but
stretches the window to one day after a stable negative: no amount of file
editing inside the worktree can create the missing remote, so the normal
freshness cycle must not keep paying for the GitHub lookup.

Mesh Channel's room poll reads that same `prClient` entry rather than calling
`get_open_pr_for_node` directly. It asks the cache when the entry was fetched
(`client.fetchedAt`) and serves the value while the window that applies to it
— one minute, or one day after a stable negative — has not elapsed. The stamp
belongs to the shared cache, so closing and reopening the chat, or switching
meshes, does not restart it, and the room's faster transcript tick costs no
GitHub request between windows.

Recovery is deliberately not another expensive poll. While a stable-negative
entry is mounted, `useOpenPr` probes `get_open_pr_remote_state_for_node` once
a minute. That command reads only local repository configuration and performs
no GitHub client construction or network I/O. When the probe observes a
GitHub-capable remote, the hook calls the cache's explicit `refresh()` path;
explicit invalidation through `refreshOpenPrByPath` /
`invalidateOpenPrForNode` likewise bypasses the stretched window. A probe
result of `missing`, `non_github`, or `unknown` leaves the entry quarantined.

### Write-path invalidation for the open-PR chip

buildmesh's own write-paths can change a node's PR state without any
file edit landing near the worktree: merging a PR in the Probe Panel
flips the open-PR answer immediately. `refreshOpenPrByPath(gitPath)`
force-invalidates every subscriber whose git path matches, bypassing
whatever freshness window the entry is in, so the chip cannot lag
behind the merge (issue #780). `invalidateOpenPrForNode(nodeId, gitPath)`
adds an explicit cache-entry drop for the case where no `useOpenPr`
instance is mounted: `notifyByPath` reaches only live subscribers, so
on its own a stamped stale entry would be served the next time the
header mounts. Spawn and Circuit OpenPr completion go through that
form (issue #1004). Both are imperative `refresh()` equivalents — they
drop the freshness stamp rather than waiting out the window — which is
why they keep working unchanged against the stretched permanent-negative
window.

### Write-path invalidation for Stage and Revert

**Stage File** and **Revert File** in the diff overlay change what git says
about a file, and staging in a linked worktree sends no `GIT_CHANGED`: the index
of such a worktree lies outside the folder the watcher observes. After either
one succeeds, the overlay calls `invalidateWorktreeChanges(gitPath)`
(`src/hooks/invalidateWorktreeChanges.ts`). It drops the cached working-tree
status, the Node Change Set of every node on that path, the repository summary
and the health of every Mesh whose root is that path, and refetches those that
are on screen.
`notifyByPath` also reaches the overlay's own subscription, once per client, so
the overlay folds those calls into one reload of the open diff. Branch status
and the open PR do not depend on the index or on uncommitted edits. The overlap
report compares the files on disk, which staging does not touch; a revert
reaches it through the watcher.

## Active keys are pinned

A key is **active** from its first keyed `subscribe` until its last one
unsubscribes. While active it is exempt from both the TTL and the cap. A
mounted panel's value can never be pulled out from under it by the passage
of time or by churn on other keys, and its `minRefetchIntervalMs` window
always applies on top.

Pinning is reference-counted, so one key with several subscribers stays
active while any of them remains. The unsubscribe closure releases the count
exactly once and is safe to call twice.

## The revisit contract

`GIT_CHANGED` is dispatched only to **mounted** subscribers. A key nobody is
watching therefore cannot be invalidated by an edit that lands while it is
off screen — its cached value silently goes stale, and nothing would correct
it until some unrelated event happened to match its path.

`read` is the freshness gate that closes this, and it is lazy: an inactive
entry is retired **when it is read**, not by a sweep timer.

- Revisit **inside** `inactiveEntryTtlMs` → the cached value is served, with
  no refetch. This is what keeps closing and reopening the Probe, or
  switching to another node and back, a cache hit rather than a git walk.
- Revisit **past** the TTL → the entry is retired and `read` reports
  *uncached*, so the caller refetches.

The consequence to keep in mind: a key off screen is only guaranteed to be
at most `inactiveEntryTtlMs` stale, not fresh. Set the TTL to the staleness
you are willing to display.

The sidebar uses that contract deliberately. Mesh rows stay mounted for
ordering and drag-and-drop even when they are outside the scroll viewport,
but `MeshItem` observes the row's viewport intersection and passes `null`
keys to its branch, health, and GitHub-url hooks while the row is offscreen.
The caches therefore treat those rows as inactive subscribers instead of
keeping the offscreen portion of the mounted list pinned and bus-refreshed.
When the row scrolls
back into view, the normal `read` contract applies: a revisit inside the TTL
is a cache hit, and a revisit past it refetches. Browsers without
`IntersectionObserver` keep the previous eager behavior rather than losing
the badges.

A key with a request still in flight is never TTL-retired by `read`. The
hook reads the cache *before* it subscribes, so retiring a running fetch
there would cancel a request the returning subscriber was about to adopt;
the completion re-stamps the key when it settles.

## Bounded cardinality

`inactiveSince` is an insertion-ordered `Map` from key to the timestamp at
which its last subscriber left. It is simultaneously:

- the **LRU** — Map iteration order is eviction order, so over-cap eviction
  takes the least-recently-inactive key with no extra index;
- the **TTL store** — the stamp is the value in the same entry;
- the **occupancy list** — a key is present only if it holds something.

A key occupies a slot when it holds a cached result (including a cached
`null`), a recorded error, **or an in-flight request** — a promise chain is
retained memory too. Including the pending case is load-bearing: it is what
makes the late-completion fence below reachable, because a key that is
unsubscribed but not yet settled is exactly the shape that could otherwise
resurrect itself.

`refresh` is reachable without a subscriber (imperative callers such as
`refreshOpenPrForNode`), so a settle that finds no live subscriber records
the key as inactive at that moment. The cap applies to those keys too.

`invalidate` drops the entry's stamp, so an emptied key does not sit in the
LRU counting against the cap.

### Late-completion fence

Eviction deletes the key's `pending` slot. Every completion already in flight
checks `pending.get(key) !== p` before it writes, so a completion that lands
after eviction adopts whatever is current (or nothing) and **cannot
resurrect the entry**. The pending slot's identity is the whole fence — there
is deliberately no generation counter and no tombstone map, because either
would grow unbounded for exactly the deleted-entity keys this policy exists
to reclaim.

## `null` versus uncached

`read` returns `undefined` for *uncached* and `null` for *cached, and known
to be empty*. Callers depend on that distinction: "no open PR" and "we have
not asked yet" are different states. Expiry always retires to `undefined`,
never to `null`, so an expired empty answer is refetched rather than
mistaken for a current one. `lastError` is gated on the same clock — a
recorded failure is per-key retained state and can never outlive the value
it belongs to.

## Failure and staleness at the hook layer

`usePathInvalidatedQuery` commits every refetch — mount, `GIT_CHANGED`, window
focus, and the imperative `refresh` — through one `settle` helper. A failed
fetch never overwrites `data`; it records `error` and leaves the last
successful value in place. That produces exactly three states a consumer can
act on:

| State | `data` | `error` | What the app actually knows |
|---|---|---|---|
| Never observed | `null` | `null` | Nothing has been asked yet |
| Observed | value (possibly empty) | `null` | A successful answer, clean or not |
| Unavailable | `null` | `Error` | The dependency never answered |
| Last known | previous value | `Error` | A real answer, now out of date |

A key change clears `data` and `error` together. The value must not outlive
the key, or switching repositories paints the previous one's rows under the
new one.

Wrapper hooks in `src/hooks/` pass these four states through instead of
narrowing them. `useChangedFiles` returns `files: GitStatus[] | null` rather
than defaulting to `[]`, because an empty list *is* the clean-repo answer —
defaulting to it is what let a failed status fetch render as "No changes".
It also returns `total` and `truncated`, so a consumer can tell a short list
from a complete one without re-deriving it. `useGitSummary` keeps
`summary: GitSummary | null` for panel-visibility compatibility and adds
`unavailable` / `stale` alongside it. When you add a consumer, read the error
channel; do not re-derive availability from an empty value.

Derive a wrapper's `unavailable` / `stale` flags from the value the consumer
actually renders, not from the raw cached `data`. A wrapper that projects its
data — `useGitSummary` collapses a zero-total summary to `null` — makes those
two disagree: after a clean repo's refresh fails, `data` is still
`{ total: 0 }` while `summary` is already `null`, so `data`-derived
`unavailable` was false with `summary` null and the surface rendered nothing.
A broken status then looked exactly like a healthy clean repo, which is the
confusion the error channel exists to prevent (issue #2328, review of #2389).
Keep the flags consistent with what is on screen: `unavailable` when there is
nothing to show, `stale` only when counts are still showing.

The hook's refetch paths each fence their own commit. The mount, `GIT_CHANGED`
and focus paths check the `useAsyncEffect` signal; the imperative `refresh` has
no signal and compares a latest-key ref with the key it started for. A cache hit
sets `loading` to false and clears `error` explicitly, so a fetch that was in
flight for the previous key cannot leave a spinner or an error behind. The
dual-key overload is chosen by the third argument: a string or `null` is the
subscription path (`null` skips the subscription), and an object or nothing is
the single-key form's options, so the path parameter must not be widened to
`undefined`. Callback-only consumers use `useGitPathInvalidation`, which applies
the same signal fence, reads the callback and options through refs, and
re-subscribes only when the path or the joined `extraPaths` change.

Each client sets its own refetch window: 2 s for the repository summary and the
changed-file lists, 3 s for branch status, 5 s for Mesh health (it walks the
root and every worktree) and 60 s for the open PR (a GitHub API call). A Mesh
or worktree whose folder was deleted stops refetching through `stopOnError:
isMeshGitUnavailable` until it is re-pointed or refreshed by hand, because its
sibling worktrees keep firing `GIT_CHANGED` (issue #2602). The exception is a
node whose spawn is still in flight (`pending`/`spawning`): its worktree
folder may not exist yet, or may still be the warm pool's directory being
renamed into place, so `useGitSummary` does not poll that path at all while
`isStartingStatus` holds and resumes once the node settles — a genuinely
deleted folder on a settled node still reports missing and stops (issue
#2922). Mesh-root subscribers pass the effective worktree container from
`useWorktreeEffectiveDir` as an extra path, so edits under a custom worktree
directory invalidate them; the hook re-resolves on `worktree-directory-changed`,
where a `null` payload means the app default moved.

`invalidateNodeCaches` drops one node's summary and open-PR entries at the two
moments the cached answer becomes structurally wrong: `node-spawn-completed`
(the worktree now exists) and `circuit-pr-ready` (a PR now exists). Without it
the refetch window would suppress the next `GIT_CHANGED`, and the watcher emits
nothing for a path until it exists. It is not called on ordinary git events.

The per-node watcher in `commands::file_watcher` emits `GIT_CHANGED` for
content changes only. notify 9's `Config::default()` also reports
`ACCESS_OPEN`, which inotify raises when a watched file or directory is opened,
read-only opens included. On Linux a watcher whose consumer reads the watched
tree then wakes itself: a refetch's own directory walk re-triggered
`GIT_CHANGED`, and `services::muse_watcher` re-read its session log in a busy
loop. `services::fs_watch::change_watcher_config` keeps `CORE` (create,
modify, remove, rename) and `ACCESS_CLOSE` (close-after-write, so a writer that
raises no modify event is still seen) and drops the opens. Every production
notify watcher builds from it: `fs_watch_tests.rs` scans the crate's
production sources on every platform and fails on a watcher built any other
way, and its Linux-only `inotify` cases pin the default's behaviour and the
fix. The Windows and macOS backends do not raise access events, so the mask is
not expected to change behaviour there.

Two consequences for surfaces. A surface that asserts a *state* (a clean
count, "No changes") must render unavailable explicitly with a retry. A
surface that only *annotates* — the `FileTree` badges, which never claim a
repo is clean — may resolve unknown status to "no badges", because withholding
an annotation cannot make a false claim.

Nothing routes a deletion event into the cache, and it does not need to.
Mesh and Agent Node deletion is reclaimed by the same policy as any other
inactive key: an id that never comes back ages out on the TTL and is evicted
by the cap on its own. Keys pinned by a live subscriber are released when
that subscriber unmounts, which is what the deletion flows already do.

## Per-entity promise maps

Two other per-entity caches sit outside the primitive and are **not** covered
by the cap, so they are evicted at the lifecycle boundary instead:

- `src/lib/providerCache.ts` — `defaultProviderByMesh`, keyed by Mesh id.
  Evicted on rejection, on a `default_provider` column write, on an app-wide
  default change, and on Mesh deletion.
- `src/lib/tauri.ts` — `scratchpadByMesh` / `scratchpadWritesByMesh`, keyed by
  Mesh id. Evicted on rejection and on Mesh deletion.

The two cleanup kinds are deliberately different, and the difference matters:

- **Rejection paths are identity-checked.** `getDefaultProvider` and
  `getMeshScratchpad` drop a slot only when it still holds *that* promise, so a
  rejection from a superseded request cannot evict a newer entry that has
  already replaced it.
- **Mesh deletion is unconditional.** `deleteMesh` clears all three slots
  without an identity check, because SQLite can reuse a Mesh rowid after the
  highest row is deleted. Dropping the stale slot is exactly right for whichever
  Mesh inherits the id, and it also guarantees a deleted Mesh leaves nothing
  behind. Deletion only reaches this on the success path — a rejected delete
  means the Mesh survived, so its cached state stays authoritative.

## Backend status line counts

`commands::git::get_git_status_blocking` owns each status observation. It
first builds the ordered, ignore-filtered rows from libgit2 status, including
the queried project's `project_path` projection, and stops at the read's
ceiling (see [Bounded changed-file reads](#bounded-changed-file-reads)). An
empty list skips the HEAD-to-workdir line diff. A nonempty list keeps that
diff HEAD-relative, so staged and unstaged changes are combined rather than
summed.

These reads never write to the repository. libgit2 2.0 (`git2` 0.22) refreshes
stale index entries during status and workdir diffs by default, which takes
`index.lock` in a worktree where an agent may be running Git.
`git::primitives::status_options` and `git::status_stats::diff_options` turn
that off; build new status and workdir-diff reads from them.

`git::status_stats` counts large, simple regular-file deltas without storing patch
lines: additions/untracked files, deletions, and byte-prefix append/truncate
edits at complete line boundaries. Workdir content is streamed through a
64 KiB buffer. Existing blob content is still loaded for comparison; this
does not make large-file reads constant-memory. Binary detection follows
libgit2's first-8,000-byte NUL rule. Missing final newlines count as a line.
Files whose delta reports less than 64 KiB stay with native patches, which
avoid the streaming probe's extra I/O on small files. This threshold selects
the calculation; it never suppresses counts.

Attributes, clean filters, autocrlf conversion, special file modes, edits
inside existing content, and partial-line prefix edits fall back to the
native patch calculation. Sizes beyond libgit2's default diff size policy
also select that fallback. There is no additional count cutoff or estimate.

Status and summary have independent backend observations. Each invocation
reopens the requested host/WSL path on the blocking pool, outside DB locks;
no backend result or failure survives a call. A file edit, HEAD/index change,
stage/revert, or manual refresh therefore needs no backend invalidation.
The frontend's path keys, event rate window, trailing refresh and error
states above remain the freshness boundary. Project folders and separate
worktrees do not share backend observations, even when their common Git
directory is the same.

The overlap benchmark found that summary's extra walk was small compared
with status's line-count work. Keeping it independent avoids making a cheap
summary wait for line statistics or introducing a second freshness policy.

One status call opens the repository a single time (issue #3140):
`git::state::status_with_project_at` runs the status walk and then resolves
the project facts from that handle (`git::project::resolve_in`), instead of
discovering the repository again for the `project_path` projection. The
status read still runs first, so its errors keep their existing shape. The
mobile change-set summary (`diff::node_changed_summary`) reads through the
summary-only `git::state::changed_summary_at`, which folds the same
rename-detecting diff as the changed-file list but skips the per-file line
counts the list carries.

### Bounded changed-file reads

Before issue #2928 a changed-file read counted the lines of each file it
listed. Counting a file's lines is a content patch over that file's content,
so the cost is linear in the changeset at roughly 3 ms per file. Measured on
a synthetic 20,200-file changeset (20,000 untracked + 200 modified files),
the read took **63 seconds** and returned 1.65 MB of JSON. The frontend
refetched that read on a two-second window (`minRefetchIntervalMs: 2_000`)
while the agent kept writing, so one agent turn could saturate the blocking
git worker for minutes.

The measurement that chose the fix: enumerating the same changeset's
**paths and statuses** cost 79 ms. Rename detection (`find_similar`) added
9 ms, and `show_untracked_content` cost nothing measurable. The cost sat in
the per-file content patch, not in the enumeration and not in the rename
detection. `Diff::foreach` measured no faster than the index walk (11.2 s
against 10.9 s on a 6,000-delta rename-shaped changeset), because the patch
is generated either way. That is why the fix bounds the counting instead of
dropping rename detection or the untracked-content option.

So the read now **enumerates every changed file and counts a bounded window
of them** (`git::state::MAX_CHANGED_FILES`, 1,000). `git::status_stats::delta_entries`
walks every delta of the diff and takes its path and status; the counting
walk then touches only the deltas inside the window:

- The rows are a **prefix of the full list** for the change set
  (`git::state::changed_file_list_in` sorts by `ChangedFileOrder` and takes
  the first 1,000): Node Change Set reads use review-weight order so source
  and tests precede generated files, lockfiles and snapshots, while the
  working-tree status walk keeps its own order. A bounded list is a prefix of
  the ordered full list rather than a reordering of the window.
- The bound is on the **counting**, not on the enumeration. Both reads still
  walk every changed file — the status walk through libgit2's status, the
  change set through a diff built with `show_untracked_content`, which loads
  an untracked file's content so its lines can be counted. That enumeration
  is what the 79 ms figure above measures, and it is a cost the bound does
  not remove: dropping `show_untracked_content` would change what an
  untracked file counts as.
- **Every reported count is exact.** `git::status_stats::delta_counts`
  computes a file's count the same way it did before the bound, so no count
  is estimated, sampled or approximated: a file inside the window carries
  its true line counts, and a file outside it carries no count at all rather
  than a wrong one. `git::state::tests::the_changed_file_list_is_bounded_by_the_ceiling`
  asserts exactly that over a 1,005-file changeset.
- The response carries the **true total** and a **summary folded over every
  changed file**, not over the window (`git::state::summarize_statuses`).
  A header that says "212 files changed" is true of the whole changeset
  even when 1,000 rows are listed.

Two details the wire shape does not carry on its own. The `summary` field
follows one counting policy, whichever read produced it
(`git::state::summarize_statuses`): the row of a file that is only in the
working tree says `untracked`, and the summary counts that file as added.
And the doc comments on the affected Rust items are the base's own wording,
restored verbatim because ADR 0061's ratchet forbids new comment text in a
changed file: they describe the read, not the window. The window's contract
is this section and ADR 0063.

The wire shape is `ChangedFileList` (`files`, `total`, `summary`). A file row
carries `binary: true` or `symlink: true` when git says so, and leaves the
field out otherwise. The mobile route `/api/agents/{id}/git/status` keeps its
**array** body — the React Native and Kotlin clients parse `it.objects()` and
read a numeric `additions` — and reports the truncation in the
`X-Buildmesh-Changed-Files-Total` and `X-Buildmesh-Changed-Files-Truncated`
headers instead.

The React Native client reads those headers. `gitStatus` in
`src/mobile/api.ts` returns a window (`files`, `total`, `truncated`, `review`),
and the mobile Changes screen renders "Showing the first N of M changed
files." when the list is a window. Its aggregate `+/-−` in the subtitle comes
from `/git/summary`, which is folded over every changed file, so that number
stays true of the whole changeset even when the list is a window.

The Android client reads them through `BuildmeshApi.getWithHeaders`, which
surfaces the response headers beside the JSON body. Its Changes screen renders
the same window notice and review-size summary; `rememberRemote` still calls
`get` and drops headers on routes that do not read them.

The surfaces say so when the list is a window. The Probe's Agent Changes
list renders "Showing N of M files changed"; the FileTree's Changed Files
section renders "Showing the first N of M changed files." with an N/M
badge; the Agent Node's diff navigation drawer renders "Showing N of M", and
the FileTree's status list, the worktree-close dialog and the mobile
Changes screen say which window they show as well. The aggregate `+/−` total
is **hidden** when the list is truncated, because a partial sum presented as
the whole is exactly the "silently wrong" outcome the bound exists to
prevent. Per-row counts stay exact and stay visible.

The refetch window is **adaptive** rather than fixed: a read that took
seconds is not re-armed two seconds later. `refetchIntervalFor` scales the
`GIT_CHANGED`-driven window by the last read's duration (2 s below a 1 s
read, 15 s below a 10 s read, 60 s above), so the refetch rate stays
proportional to the cost of the read. The 1 s floor is what the bound's own
benchmark needs: the 20,000-file read takes about 2.1 s, so it lands in the
15 s window rather than the old 2 s one. The window applies to the
bus-driven path only: `pathInvalidatedCache`'s imperative `refresh()` reads
the value without consulting it, because the caller asked for that read.

The regression coverage for all of this is
`tests/unit/changed-files-window.test.tsx`: the window buckets, a bus
refetch that is suppressed inside the scaled window and honoured after it, a
manual `refresh()` that is not gated by the window, and the "Showing N of
M" text on the Changed Files section, the Agent Changes list and the diff
navigation drawer. `tests/unit/worktree-close-dialog.test.tsx` pins the
window text on the close dialog, whose confirmation names the files that
"Remove anyway" would discard. The Rust side pins the bound itself for
both reads (`git::state::tests::the_changed_file_list_is_bounded_by_the_ceiling`
for the change set and `the_status_list_is_bounded_by_the_ceiling` for the
working-tree status) and the rename display
(`a_moved_file_still_reads_as_one_renamed_row`).

One changed-file read is still unbounded, and it is not one of the two this
bound covers: the turn-finished banner's totals
(`diff::engine::diff_counts_against_base`) read and count every changed
file's content, because those two numbers are meant to describe the whole
change set. Bounding it would turn them into a partial sum, which is the
outcome this bound exists to prevent, so it stays whole and is recorded here
as the follow-up.

`src-tauri/src/git/state_bench_tests.rs` is the benchmark that pins this. It
builds a ~20,000-file changeset and prints
`CHANGED_FILES_BENCH files=… rows=… total=… elapsed_ms=…`. Run it with
`cd src-tauri && cargo test --lib git::state::bench -- --ignored --nocapture`.
The recorded measurement is `files=20000 rows=1000 total=20000
elapsed_ms=2075.3` — 2.1 s against the 63 s it replaced; reproductions on
the same machine measured 2.2-2.4 s. The benchmark asserts an absolute
ceiling of 5 s on that read, so the budget is enforced by the test rather
than described in prose. The bench is `#[ignore]`d, so no CI lane runs that
wall-clock assertion; what the lanes do run is the window bound itself —
1,000 rows, exact counts and the true total, asserted by the two Rust tests
above.

### Reproducing the status benchmark

Build mobile assets, then run `node scripts/bench-git-status.mjs
.tmp/git-status-results.json`. `BUILDMESH_STATUS_BENCH_READS` sets the reads
per case (default five). The runner compiles and snapshots an owned test
binary using the Rust shard runner's worktree checks. It invokes the real
blocking commands in fresh processes, creates fixtures outside those
processes, and retains fixtures, the executable and JSON under `.tmp/`.
Run it before and after changing the implementation, using the same machine
and build profile; these are debug test builds, not production latency claims.

Cases cover clean/small edits, 1/10/100 MiB generated text with an appended
line, 100 MiB untracked text, 2,000 small modified files, 100 generated files
of 1 MiB each, and four simultaneous
worktrees with 10 MiB untracked text each. Status/summary overlap is measured
for both the many-file and multi-worktree cases using per-round barriers.
Results include per-read latency, row and line totals, status/diff/patch
invocations, and Windows peak committed private memory and working set.
`rows` is the true number of changed files; `counted_rows` is how many of them
the bounded read reported rows for, and the line totals are the sum over those
rows.

The Windows memory figures read the current process through the pseudo handle
`-1`, and the counter struct carries the EX private-usage field. The same
Win32 symbol is bound twice in the crate's test build — once for this
benchmark and once for the diff-engine benchmark — so the two declarations
must keep the same field layout: rustc's `clashing_extern_declarations` lint
rejects a second binding whose struct differs, even in test-only code.
Other platforms report memory as unavailable; Rust allocator counts alone
would omit libgit2's C allocations.
The 10 MiB case also measures an interior edit that uses native fallback.
An optional second argument selects a previously retained owned executable
instead of compiling, so the same fixtures can be rerun against a recorded
baseline binary; its worktree stamp is still checked.
An optional third argument supplies a baseline executable to compare both
binaries against the same fixtures with alternating pair order. The
[Windows benchmark record](../archive/2026-10/git-status-benchmark.md)
documents measured benefits and native-fallback costs.

## Mesh overlap freshness

The Mesh Overlaps destination and the sidebar overlap markers share one
dual-keyed cache entry per Mesh (`useMeshOverlapReport` in
`src/hooks/useMeshOverlapReport.ts`), subscribed to the Mesh path plus its
effective worktree directory. A worktree edit or base-ref move therefore
invalidates the report like other Git reads, with a five-second bus window
matching Mesh health. The report command itself has no backend cache: every
call re-opens the node repositories outside DB locks and returns fresh
changed-file windows, stale-base counts, and base-conflict results (including
uncommitted and untracked worktree changes checked via a temporary snapshot
tree). Pairwise conflict prediction is deliberately not part of the report
read; it is an explicit `get_mesh_overlap_pair_conflict` call so opening the
Probe or drawing sidebar markers does not pay for merges on every refresh.
Sidebar report reads are enabled only for visible, expanded Meshes.

## Tests

`tests/unit/path-cache-retention.test.ts` covers the retention contract:
settled cardinality after thousands of query/switch/delete cycles, active
pinning under churn and under time, both sides of the revisit window,
late-completion and late-rejection fencing, `null`/uncached semantics, error
expiry and isolation, and the dual-key shape.

`tests/unit/path-cache-request-ownership.test.ts` covers the neighbouring
concern — request coalescing, supersession, and trailing-refetch cleanup —
which is a separate axis from how much the cache keeps.

`commands::git_tests::status_counts` exercises the actual blocking command,
compares counts against the native patch implementation, and checks that
clean reads and simple deltas avoid diff/patch work. Existing Git command
tests cover ignored Windows junctions, project-folder actions and worktree
isolation.

`git::state::tests` pins the bound itself: a 1,005-file changeset reports
1,000 rows with a `total` of 1,005, an exact count on every reported row and
a summary over all 1,005 files; a staged move still reads as one `renamed`
row carrying its `old_path`.
