# ADR 0020 — Background mesh sync, spawn-time fetch TTL, and warm pool on by default

## Status

Accepted (2026-07-11)

## Context

Buildmesh's core interaction — click Spawn, get a working agent terminal — has
accumulated latency from three individually-reasonable decisions:

1. **ADR 0001** put a synchronous `git fetch` + `git pull --ff-only` on every
   fresh-worktree spawn so a new Agent Node always starts from the latest
   upstream. That's a network round-trip (typically 0.5–3s, bounded at 30s by
   `SPAWN_FETCH_TIMEOUT`) sitting directly on the click-to-terminal path, paid
   again on every spawn even when the same Mesh was fetched seconds earlier.
2. **The pre-spawn worktree pool** (PRD #608, issues #609–#653) eliminates the
   multi-second cold checkout — but shipped **off by default**
   (`pre_spawn_pool_size DEFAULT 0`), so in practice most spawns stayed cold.
3. **Nothing fetched in the background.** The pool worker refilled worktrees
   but never fetched, so pool freshness depended entirely on spawn-time
   fetches — and manual warm-claim spawns *skip* the fetch (the pool path
   already exists), so a manual-spawn-only workflow could drift stale
   indefinitely.

The correctness goal behind ADR 0001 — "a new worktree starts from the latest
upstream" — does not actually require the fetch to happen *at spawn time*. It
requires the Mesh to be *recently fetched*.

## Decision

Three coordinated changes:

### 1. Background mesh sync (`services::pool_worker`)

The existing idle-gated pool worker now also runs the spawn-style auto-sync
(`git::sync::locked_fetch_origin_blocking` — same per-Mesh sync lock, same
dirty-skip / no-remote-skip / `--ff-only --no-rebase` semantics, same 30s
timeout) for each worktree-enabled Mesh, at most once per
`BACKGROUND_SYNC_INTERVAL` (3 min) per Mesh. When the fetch advances the base
ref it triggers the existing `warm_pool::on_fetch_completed` freshness pass,
so pool entries are continuously re-pointed at the latest SHA — closing the
manual-warm-claim staleness gap for free.

The cadence is gated on the last *attempt* (not last success), so an offline
machine retries once per interval, not once per 2s tick.

### 2. Spawn-time fetch TTL (`services::fetch_freshness`)

An in-memory per-Mesh registry records when a fetch last *succeeded* (stamped
by the background sync, spawn-time fetches, and the manual Sync command — all
of which funnel through the two `locked_*` sync wrappers). The spawn path
skips its blocking `fetch_origin` when the Mesh's last successful sync is
younger than `SPAWN_FETCH_TTL` (5 min).

- The registry is in-memory only: fetch recency is meaningless across an app
  restart, so the first spawn/worker pass after launch always re-syncs.
- The **PR-head fetch is never skipped** — landing on the PR's actual commits
  is correctness, not freshness, and the SHA-drift check (#444) depends on it.
- **User override:** the manual Sync button fetches unconditionally (and
  re-stamps the registry, making the next spawn instant).

### 3. Warm pool on by default (schema v24)

`pre_spawn_pool_size` now defaults to **1** for new meshes, and a one-time
backfill flips existing worktree-enabled meshes still at 0 to 1. The backfill
is gated on its own `app_settings` flag (`pool_default_backfill_v24`), written
only after the UPDATE commits — crash-safe, and a user who later opts a mesh
back to 0 is never overridden again. Worktree-disabled meshes are untouched.

Trade-off acknowledged: a pre-v24 explicit 0 is indistinguishable from
never-configured (the same COALESCE-default ambiguity as `base_ref`), so the
flip overrides both — once. The Worktrees Probe remains the opt-out.

## Consequences

- **Steady state, warm pool hit:** click-to-terminal drops to roughly the PTY
  + agent-CLI boot time. No network round-trip (TTL skip), no checkout
  (pool adopt), for manual AND issue/PR spawns.
- **Worst-case staleness** of a new worktree is bounded at ~`SPAWN_FETCH_TTL`
  (5 min) of upstream commits, and in practice ~3 min (the background
  cadence). ADR 0001's warning toasts are unchanged for the cases that still
  fetch.
- **Disk/IO cost:** one standing pre-warmed worktree per mesh, plus a
  narrow single-branch `git fetch` per mesh every 3 minutes while idle. Both
  are bounded and idle-gated; the fetch reuses every existing serialization
  primitive (per-Mesh sync lock) so it cannot collide with spawns or manual
  syncs.
- The `spawn_timing:` log gains a `fetch_origin_skipped_fresh` checkpoint and
  the spawn diag stream a `fetch_origin skip:fresh` event, so the skip is
  observable and regression-guardable.

## Relationship to prior ADRs

- **ADR 0001** (auto-sync on spawn): semantics preserved, timing relaxed from
  "at spawn" to "within the TTL". The sync algorithm, dirty-skip policy, and
  warning surfaces are untouched.
- **ADR 0004** (optimistic close): unchanged — close was already off the hot
  path; this ADR is the spawn-side counterpart.
- **PRD #608 / issues #609–#653** (warm pool): the pool's "PR-style fetch
  intentionally omitted" note in `services::warm_pool` is now resolved by the
  background sync + `on_fetch_completed` pairing.

## Amendment (2026-10-23): the fetch-recency registry moved into `git/`

Issue #2533 moved the per-Mesh fetch-recency registry this ADR describes from
`services::fetch_freshness` to `git::fetch_freshness` — it is Git-domain
coordination, not a service, and leaving it in `services/` would have kept a
`git/` → `services/` import alive. The module path in the section-2 heading
above is the historical one; the current home is `git::fetch_freshness`.

**Behaviour.** `SPAWN_FETCH_TTL` is still 5 minutes, the
spawn-time skip still keys on the last *successful* sync, the background
worker still runs on the last-*attempt* cadence with `BACKGROUND_SYNC_INTERVAL`
at 3 minutes, and `warm_pool::on_fetch_completed` still runs when the fetch
advances the base ref. The per-Mesh fetch/sync lock moved the same way
(`services::sync_lock` → `git::sync_lock`).

See ADR 0007's amendment and `docs/development/module-map.md` for the one-way
dependency rule this move serves.

## Amendment (2026-11-19): a permanently failing fetch pauses the Mesh

Before this amendment, the background sync applied the same three-minute
attempt cadence to a transient failure and to a failure that only a
configuration change can fix. A Mesh whose `base_ref` names a branch the
remote does not have fails on each attempt with `fatal: couldn't find remote
ref refs/heads/main`, so the cadence produced a wasted `git` process tree per
attempt — 1,303 such failures across the retained hub logs.

The decision, in two parts:

1. **Classify the failure.** `git::fetch_failure::classify_fetch_failure`
   reads git's own stderr and sorts a failure into *permanent* (the remote
   lacks the branch, the remote is gone, the credentials are refused) or
   *transient* (timeout, network, local lock contention). An unrecognised
   failure stays transient, so the policy does not stop a Mesh's sync on the
   strength of a message it did not understand. The markers are deliberately
   narrow: a phrase like "not found" is matched only in git's own
   `repository '…' not found` shape, because an HTTP error body that
   mentions it says little about whether the remote is still there.
2. **Pause the permanent one.** A permanent failure records itself against
   the Mesh and pauses its background sync for at least an hour
   (`git::fetch_failure::PERMANENT_BASE_INTERVAL`), doubling per further
   failure and capped at 24 hours. The record is keyed on the Mesh's
   identity and its *configured* `base_ref`: changing that setting resumes
   the sync at once, and a successful fetch of the Mesh clears the record,
   so a repaired remote is picked up rather than waited out. The pause is
   checked before the attempt clock and before the repository probe, so a
   paused Mesh costs a map lookup per tick.

Transient failures keep the existing three-minute retry — that is what makes
an offline laptop recover on its own.

The reason is surfaced **once** on the Mesh, through the existing
`mesh-sync-warning` channel (a toast plus the sidebar row's failure icon),
naming the branch the remote lacks and offering the remote's actual default
branch — read from the local `refs/remotes/<remote>/HEAD` symbolic ref
first, and from `git ls-remote --symref` only when that is missing.
Buildmesh does **not** rewrite the Mesh's `base_ref`: that is the user's
decision, and issue #2832 puts it out of scope.

The DIAG line splits the two failure kinds —
`bg_sync=att:N/adv:N/fail_perm:N/fail_trans:N/last_ms:N` — so a climbing
`fail_perm` reads as a misconfigured Mesh while a climbing `fail_trans`
reads as the network.

## Amendment (2026-12-05): fetch admission — cap, coalescing, timeout backoff

Issue #2969: repeated 30-second fetch timeouts across several meshes (56
Git subprocess timeouts in the 2026-12-04 hub session, seven concurrent
Git child processes at the sample) with no isolation between them. Three
mechanisms, all admitted at the existing locked-sync seam:

1. **A process-wide fetch gate** (`git::fetch_gate`). At most
   `BUILDMESH_FETCH_CONCURRENCY` network fetches run at once (default 3),
   and at most a third of those (at least one) may be background work.
   Foreground callers — spawn auto-sync, the PR-head fetch, manual Sync,
   prune — wait boundedly and are admitted ahead of waiting background
   callers; background callers (the pool worker) never wait: a full gate
   defers them to the next tick, recording nothing. Local operations
   (`worktree add`, status) never take a permit.
2. **Per-repository coalescing** (`git::sync_lock` coalesced variants).
   A caller that arrives while a sync for its repository is in flight
   shares that execution's result instead of queueing a duplicate fetch
   behind it. The plain lock is unchanged for non-fetch users (worktree
   creation still serializes by queueing).
3. **Failure-class-aware transient backoff** (`git::fetch_failure`).
   Deadline (`Timeout`) and transport (`Network`) failures are now
   distinct classes from the residual `Transient`. Repeated timeouts or
   transport failures pause the Mesh's background sync on a graduated
   schedule — 3 min, 6 min, 12 min, 24 min, capped at 30 min — reset by
   the next successful fetch. The first failure still retries on the
   normal three-minute cadence; the escalation is logged once per step
   and then goes quiet. `fail_trans` remains the sum of the three
   transient kinds; `fail_timeout` and `fail_net` split it on the DIAG
   line.

Foreground control-plane priority is unchanged and layered: the #2979
blocking lanes keep terminal control signals off the Git lane entirely,
and within fetch admission a waiting foreground caller blocks new
background admissions. A deferral at any layer is `FetchError::Busy` /
`SyncOutcome::Busy`, never a fetch failure, so it stamps no attempt and
arms no backoff.

## Amendment (2026-12-07): dormant quiet-upstream backoff

Issue #2930 measured the cost of the fixed three-minute cadence. On the
reporting hub, about 22 distinct repositories produced roughly 340
`git fetch` subprocesses per hour around the clock and 6,531 fetches on
2026-12-01. Over 2026-11-19 to 2026-12-01, 1,290 of those subprocesses
crossed the two-second slow-operation threshold — at least 43 minutes of
slow subprocess wall time over 12 days, before counting fetches below the
threshold. The session DIAG sample was
`bg_sync=att:2356/adv:132/fail_perm:3/fail_trans:1`: only 5.6% of attempts
advanced a ref, so 2,224 attempts in that sample could neither refresh a
warm worktree nor produce downstream ref-change work. The 132 advancing
fetches are the upstream bound on downstream `git-changed` / warm-pool
refresh work: one advancing fetch can trigger one refresh pass, while the
2,224 non-advancing attempts produced no downstream ref-change event or
refresh work at all. The measured downstream cost is therefore 132
advance-triggered passes in the sample, not one per fetch attempt.

A probe-first design was measured and rejected: on this checkout
`git ls-remote` took about 2.10–2.24s while an up-to-date fetch dry run
took about 1.91–2.43s. Process startup plus the network round-trip
dominates, so the probe would add a second similarly-priced remote operation
rather than avoid the fetch cost. A local ref/FETCH_HEAD check cannot know
whether the upstream moved.

The cadence is now adaptive on two axes:

1. **Recent use keeps the fast cadence.** A mesh whose most recent spawn
   provision is inside `BACKGROUND_SYNC_ACTIVE_WINDOW` (one hour) stays at
   the original three-minute interval. This preserves the spawn-freshness
   benefit while the user is actively starting work in that mesh. Terminal
   output from an already-running agent does not count: a chatty long-running
   agent does not imply that another spawn is imminent.
2. **Dormant quiet upstreams back off.** After that spawn-recency window, a
   successful background fetch whose comparison confirms no base-ref
   movement increments the mesh's quiet streak. The next interval doubles
   through 3, 6, 12 and 24 minutes, capped at 30 minutes. A fetch that
   advances the ref clears the streak and returns the mesh to three
   minutes. `NoUpstream` and `ComparisonFailed` are unknown advancement
   states, not quiet-upstream evidence: they neither increment nor clear
   the streak. A no-change foreground fetch neither increments nor clears
   the streak; it is consistent with quiet-upstream evidence, while any
   observed advance clears it through the shared sync stamping path.

A non-busy fetch failure clears the quiet streak. This preserves the
failure-cadence contract: the first timeout or network failure retries on
the normal three-minute cadence, repeated deadline/transport failures use
their own graduated backoff, and permanent failures use their longer pause.
Quiet-upstream evidence never overrides those failure schedules.

The spawn path and `SPAWN_FETCH_TTL` are unchanged: a spawn still skips its
fetch only when the last successful fetch is inside five minutes, and a
stale mesh still verifies freshness with its own bounded fetch. The explicit
trade-off is that the first spawn after a mesh has been dormant long enough
to back off may pay that foreground fetch. Repeated use re-enters the fast
cadence for the next hour, so active spawn workflows keep the ADR 0020
behaviour. Permanent-failure pauses, transient-failure backoff, busy
deferrals, and attempt stamping are unchanged; a background deferral still
writes no attempt stamp.

Projection, using the sample's roughly 0.84 ref-advances per repository-hour
(132 advances across 22 repositories over the roughly seven-hour window implied
by 2,356 attempts at 5.6 attempts/minute) and modelling upstream movement as a
Poisson process: the fixed cadence is 20 polls per repository-hour (440/hour
across 22 repositories; the observed implementation cost was about 340/hour).
The dormant adaptive schedule projects to about 3.7 polls per repository-hour,
or 82/hour across 22 dormant repositories — about 76% below the observed cost
and 81% below the fixed theoretical cost. A continuously active mesh
deliberately remains at 20 polls/hour; for example, four continuously active
meshes plus 18 dormant meshes project to about 146/hour. Runtime confirmation
should compare the `bg_sync=att` rate in subsequent DIAG samples with this
projection rather than treating the all-active upper bound as a regression.

## Amendment (2026-12-11): filesystem remotes answer `HEAD` in process

Issue #2628's parallel-verify evidence showed that even the five-second
`git ls-remote --symref` default-branch probe is a wall-clock process-startup
budget. The default-branch lookup described above now has three tiers rather
than two:

1. the local `refs/remotes/<remote>/HEAD` symbolic ref;
2. for an unambiguous absolute filesystem remote, a direct libgit2 read of
   the remote repository's `HEAD`, used only when that symbolic `HEAD` names
   an existing `refs/heads/*` branch; and
3. the existing bounded `git ls-remote --symref` subprocess probe.

"Unambiguous" is platform-conditional: a Windows drive-letter path such as
`C:/remote.git` or `C:\remote.git` is accepted only on Windows, and a POSIX
absolute path such as `/srv/remote.git` is accepted only off Windows. Relative
paths, `file://` URLs, UNC/share paths, scheme URLs and SSH/scp-like
`host:path` shapes are not guessed; they keep the subprocess transport
boundary.

The middle tier is deliberately **not** inside the five-second subprocess
budget: it is ordinary filesystem I/O in the pool-worker thread, justified
when the remote repository is already local. A network filesystem mounted as
an ordinary path — a Windows mapped drive or an NFS mount, for example — is
indistinguishable from that local shape and may still block the caller. That
residual risk is accepted for the fast path; explicit network, SSH, UNC and
`file://` remotes remain bounded by the subprocess probe.
