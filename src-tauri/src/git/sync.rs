//! Mesh auto-sync: fetch + fast-forward the parent Mesh before a worktree spawn.
//!
//! `fetch_origin` is the best-effort, never-blocking auto-sync that runs before
//! a new Worktree Node is cut (ADR 0001). It used to live in `env`; it belongs
//! with the rest of Buildmesh's git access (ADR 0007).
//!
//! `do_sync` is the shared fetch+ff-pull algorithm (issue #274) used by both
//! the spawn-time auto-sync (`fetch_origin`, with a remote-derivation wrapper
//! around it) and the manual `git_sync` Tauri command in `commands/git.rs`
//! (which resolves the remote from the current branch's upstream and passes
//! it through). `commits_behind_upstream` is the shared "how far behind"
//! helper consumed by `do_sync` itself.
//!
//! Keeping the algorithm in one place closed the latent bug where
//! `git_sync` lacked `--no-rebase` (the #213 fix) and means future fixes
//! to the fetch/pull logic land in one file.

use crate::env::to_host_path;
use crate::git::primitives;
use crate::process_util::{git_command, run_command_with_timeout};
use std::time::Duration;

/// Outcome of a single `fetch_origin` invocation. The variants let the
/// caller (spawn.rs) decide whether to surface a warning toast without
/// having to reparse strings — every non-`Skipped*` non-`UpToDate` outcome
/// is something the user might want to know about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FetchOutcome {
    /// Fetched `new_commits` commits but the fast-forward pull was
    /// skipped because local working-tree changes would be overwritten
    /// by it (issue #213's "skip if dirty" criterion, sharpened by
    /// ADR 0033: only *overlapping* local changes block — edits and
    /// untracked files in paths the incoming commits never touch do
    /// not). The fetch half always runs: it never touches the working
    /// tree, and the remote-tracking refs it updates are what worktree
    /// nodes are cut from. Silent from the spawn's perspective: the new
    /// node is cut from the just-fetched ref, and the user already
    /// knows their own checkout is dirty.
    FetchedButDirty {
        new_commits: u32,
        /// Repo-relative paths whose local changes block the ff-pull
        /// (the intersection `ff_pull_blockers` computed). Empty when
        /// the block was fail-closed on an unreadable status.
        blocking_paths: Vec<String>,
    },
    /// No `origin` remote is configured. A purely local Mesh is a
    /// valid setup; we don't surface a toast for that.
    SkippedNoRemote,
    /// Fetched and there were no new commits to pull — already up to
    /// date.
    UpToDate,
    /// Fetched and fast-forwarded `new_commits` commits onto the
    /// current branch. The Agent Node will start from the latest
    /// upstream HEAD.
    Synced { new_commits: u32 },
    /// Fetched `new_commits` commits but the fast-forward was rejected
    /// (local history has diverged from the remote). The Agent Node
    /// still spawns — from the local HEAD — but the user should be
    /// told the auto-sync was partial, so this is the case that
    /// surfaces a warning toast.
    FetchedButDiverged { new_commits: u32, reason: String },
}

/// Failure modes for `fetch_origin` that the caller should treat as
/// "auto-sync unavailable, proceed with local HEAD anyway". The
/// variants carry enough context to compose a user-readable toast.
///
/// `RepoUnusable` also carries whether the fetch had already completed when the
/// repo became unopenable: `do_sync` fetches first and reopens the repo for the
/// count-behind, and that reopen can be what fails. Dropping the fact here would
/// make the spawn path stamp a mesh stale after a fetch that had just succeeded,
/// and fetch it again for no reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FetchError {
    /// The path exists but isn't a git repository (or can't be
    /// opened as one). Unusual — a Mesh without a repo is a
    /// misconfiguration — but we still proceed to spawn since the
    /// agent's behaviour with a non-repo path is a separate concern.
    RepoUnusable {
        reason: String,
        /// True when this was returned after the fetch completed.
        fetch_completed: bool,
    },
    /// `git fetch` itself failed (most commonly: no network, DNS
    /// failure, or `origin` was removed between the no-remote check
    /// and the fetch). Carries stderr for the toast.
    FetchFailed(String),
    /// Admission control (issue #2969) turned this caller away before any
    /// fetch ran: the fetch-concurrency gate was full for the whole wait
    /// budget, or — on the background path — another sync for this
    /// repository is already in flight and the caller coalesced onto a
    /// deferred result. Carries the human-readable reason for the toast.
    /// Distinct from `FetchFailed` so no caller mistakes "never ran" for
    /// "the remote refused us" (and no backoff registry records it).
    Busy(String),
}

impl FetchError {
    /// The twin of [`FetchOutcome::fetched_ok`] for the error arm, so a sync
    /// that fetched and then failed to read the result still counts as fresh.
    /// Without it the spawn path would stamp such a mesh stale and re-fetch
    /// upstream for no reason.
    pub(crate) fn fetched_ok(&self) -> bool {
        match self {
            Self::RepoUnusable {
                fetch_completed, ..
            } => *fetch_completed,
            Self::FetchFailed(_) | Self::Busy(_) => false,
        }
    }
}

impl FetchOutcome {
    /// True iff the fetch step reached the remote and completed — the
    /// spawn-time twin of [`SyncOutcome::fetched_ok`]. Used to stamp the
    /// per-Mesh fetch-freshness registry so a subsequent spawn within
    /// `fetch_freshness::SPAWN_FETCH_TTL` can skip its own fetch.
    pub(crate) fn fetched_ok(&self) -> bool {
        matches!(
            self,
            Self::UpToDate
                | Self::Synced { .. }
                | Self::FetchedButDiverged { .. }
                | Self::FetchedButDirty { .. }
        )
    }

    /// True iff the fetch actually advanced the local ref. Only the two
    /// variants that fetched new commits qualify — `UpToDate` and the
    /// `Skipped*` variants did not move anything. Used by the spawn path
    /// (issue #613 AC3) to decide whether to kick a freshness pass on the
    /// warm pool, and by the manual `git_sync` command for the same
    /// decision. Single-sourced here so the two sites stay in lockstep
    /// (issue #634).
    pub fn advanced_ref(&self) -> bool {
        matches!(
            self,
            Self::Synced { .. } | Self::FetchedButDiverged { .. } | Self::FetchedButDirty { .. }
        )
    }
}

/// The shared outcome of a fetch+fast-forward pull sync, used by both
/// the spawn-time auto-sync (`fetch_origin`) and the manual `git_sync`
/// command. The two callers each map this to their own contract shape
/// (`FetchOutcome` / `FetchError` and `GitSyncResult` respectively) so
/// the wire types stay distinct even though the algorithm is unified
/// (issue #274).
///
/// All non-`Ok` cases — including the ones the callers treat as
/// "error" — are folded into the enum (no `Result` wrapper). The
/// callers decide what to do with each variant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SyncOutcome {
    /// Fetched `new_commits` commits but the fast-forward pull was
    /// skipped because local working-tree changes would be overwritten
    /// by it. Since ADR 0033 the gate is the precise
    /// `ff_pull_blockers` intersection — a dirty tree alone no longer
    /// blocks: local edits and untracked files in paths the incoming
    /// commits do not rewrite are preserved by `git pull --ff-only`
    /// and the pull runs. The fetch half always runs: it never touches
    /// the working tree, and the remote-tracking refs it updates are
    /// what worktree nodes are cut from. Pre-2026-07-17 the dirty gate
    /// sat before the fetch, so a mesh whose root checkout stayed dirty
    /// never freshened its refs on ANY path (background worker, spawn,
    /// manual Sync click).
    FetchedButDirty {
        new_commits: u32,
        /// Repo-relative paths whose local changes block the ff-pull
        /// (the intersection `ff_pull_blockers` computed). Empty when
        /// the block was fail-closed on an unreadable status.
        blocking_paths: Vec<String>,
    },
    /// The named remote is not configured on the repo. A purely local
    /// Mesh is a valid state; we don't surface a warning for that.
    SkippedNoRemote,
    /// Fetched; no new commits to pull.
    UpToDate,
    /// Fetched successfully, but the current branch has no upstream to
    /// compare against, so nothing established how far behind it is. Common
    /// cause: a branch that gained a remote via `git remote add` but has
    /// never been pushed, so no tracking relationship exists.
    ///
    /// Distinct from [`UpToDate`], which asserts a comparison ran and found
    /// zero: here no comparison was possible, so reporting "already up to
    /// date" would be a claim we cannot support. Also distinct from
    /// `SkippedNoRemote` — the fetch DID run, so the remote-tracking refs
    /// are current.
    NoUpstream,
    /// Fetched successfully, but comparing the local branch against upstream
    /// failed for a reason other than a missing upstream (perm denied on
    /// .git/HEAD, corrupt object db, refdb lock contention). The fetch DID
    /// happen — the remote-tracking refs are current — but the mesh's position
    /// relative to upstream was never established, so this must not be
    /// reported as `UpToDate`: that reads as "verified in sync", which would
    /// resolve attention cards and clear failure badges for a mesh nobody
    /// checked. Carries the git2 error.
    ComparisonFailed { reason: String },
    /// Fetched and fast-forwarded `new_commits` commits onto the
    /// current branch.
    Synced { new_commits: u32 },
    /// Fetched `new_commits` commits but the fast-forward was rejected
    /// (local history has diverged from upstream). The spawn still
    /// proceeds from the local HEAD; callers surface a warning so the
    /// user can decide what to do.
    FetchedButDiverged { new_commits: u32, reason: String },
    /// `git fetch` itself failed (most commonly: no network, auth
    /// failure, or remote deleted between the has-remote check and
    /// the fetch). Carries stderr.
    FetchFailed { reason: String },
    /// Admission control (issue #2969) deferred this sync before it ran:
    /// the fetch-concurrency gate stayed full for the wait budget. The
    /// manual Sync surface reports it as busy rather than failed — the
    /// remote was never asked.
    Busy { reason: String },
    /// `git pull --ff-only` (Step 6) timed out — distinct from
    /// [`FetchedButDiverged`] (pull RAN and was rejected) and from
    /// [`FetchFailed`] (the FETCH step failed, no commits arrived).
    /// A pull timeout means commits were fetched but the fast-forward
    /// couldn't apply in time — usually a half-open connection on the
    /// post-fetch socket. Carries the timeout error so the UI can
    /// render a "stuck pull" toast without falsely reporting "fetched
    /// N but diverged" (issue #762 review — pre-#762 the pull path
    /// only had spawn-failure / non-zero-exit; the timeout made the
    /// diverged variant misclassify a network hang).
    PullTimedOut { new_commits: u32, reason: String },
    /// The path isn't a usable git repository. Unusual — a Mesh
    /// without a repo is a misconfiguration — but spawn / sync
    /// proceed anyway since the worker's behaviour on a non-repo
    /// path is a separate concern.
    ///
    /// `fetch_completed` separates the two ways this is returned: opening
    /// the repo BEFORE the fetch fails (`false`), and re-opening it for the
    /// count-behind AFTER a successful fetch fails (`true`). Without it the
    /// caller cannot tell "nothing was fetched" from "fetched, then could not
    /// read the result", and the first is what a stale marker would look like.
    RepoUnusable {
        reason: String,
        fetch_completed: bool,
    },
}

impl SyncOutcome {
    /// True iff the fetch step itself reached the remote and completed —
    /// the remote-tracking refs are now current, regardless of whether new
    /// commits arrived or the parent's checkout could fast-forward. This is
    /// the predicate the per-Mesh fetch-freshness stamp
    /// (`crate::git::fetch_freshness::note_success`) keys on: a worktree cut
    /// after any of these outcomes is cut from up-to-date refs.
    ///
    /// `PullTimedOut` counts — the FETCH succeeded; only the working-tree
    /// fast-forward hung. `ComparisonFailed` and `NoUpstream` count too: in
    /// both the fetch succeeded and only the count-behind read failed to
    /// produce a number. `SkippedNoRemote` does NOT count (no fetch ran), and
    /// neither does `FetchFailed`. `RepoUnusable` depends on WHEN it was
    /// returned: reopening the repo for the count-behind can fail after a
    /// completed fetch, and the refs are current either way — stamping that
    /// mesh stale because the *reader* failed would be exactly backwards.
    pub(crate) fn fetched_ok(&self) -> bool {
        match self {
            Self::RepoUnusable {
                fetch_completed, ..
            } => *fetch_completed,
            other => matches!(
                other,
                Self::UpToDate
                    | Self::ComparisonFailed { .. }
                    | Self::NoUpstream
                    | Self::Synced { .. }
                    | Self::FetchedButDiverged { .. }
                    | Self::FetchedButDirty { .. }
                    | Self::PullTimedOut { .. }
            ),
        }
    }

    /// Same predicate as [`FetchOutcome::advanced_ref`] — the two enums
    /// map 1:1 (`fetch_origin` translates `SyncOutcome → FetchOutcome` at
    /// `sync.rs:568-578`) but the manual `git_sync` command consumes
    /// `SyncOutcome` directly, so this lives on both to keep the predicate
    /// single-sourced (issue #634). Returns `false` for the two error-shaped
    /// variants (`FetchFailed`, `RepoUnusable`) — neither advanced the ref,
    /// and the caller can't usefully schedule a refresh pass on a failure.
    /// `ComparisonFailed` also returns `false`, even though its fetch
    /// succeeded: the count-behind produced no number, so we do not know
    /// whether new commits arrived, and resetting the warm pool onto a SHA we
    /// never confirmed is the phantom advance `PullTimedOut` avoids. The refs
    /// are still fresh — that is `fetched_ok`'s job — but the pool must not
    /// move. `NoUpstream` returns `false` for the same reason: no comparison
    /// ran, so there is no confirmed new commit to move onto.
    pub(crate) fn advanced_ref(&self) -> bool {
        matches!(
            self,
            Self::Synced { .. } | Self::FetchedButDiverged { .. } | Self::FetchedButDirty { .. }
        )
    }
}

/// The shared fetch+ff-pull algorithm used by the spawn-time auto-sync
/// (`fetch_origin`, issue #213) and the manual `git_sync` Tauri
/// command (issue #274). Steps:
///
/// 1. **Open the repo** at `host_path`. On failure → `RepoUnusable`.
/// 2. **Has-remote check.** If `find_remote(remote)` fails → `SkippedNoRemote`.
/// 3. **`git fetch <remote> <refspec>`.** On spawn failure or
///    non-zero exit → `FetchFailed` with stderr. The refspec is built
///    explicitly (`+refs/heads/<branch>:refs/remotes/<remote>/<branch>`,
///    or the `*` glob form when `branch` is `None`) so the remote-
///    tracking refs are GUARANTEED to advance — a repo whose remote was
///    wired URL-only (no `remote.<r>.fetch` config line) otherwise
///    fetches into `FETCH_HEAD` only, leaving `refs/remotes/*` frozen
///    (the 2026-07-17 pixelcache incident: manual Sync reported
///    "Already up to date" while worktree nodes were cut from a
///    five-day-old SHA). Narrowing to one branch is the spawn-time
///    latency fix from `parse_branch_for_base_ref`; the manual
///    `git_sync` passes `None`.
/// 4. **Count-behind** via [`commits_behind_upstream`]. "No upstream
///    configured" returns [`SyncOutcome::NoUpstream`], NOT `UpToDate`:
///    `UpToDate` asserts a comparison ran and found zero commits behind, and
///    nothing was compared here (most common cause: a fresh local-only branch
///    that just gained a remote via `git remote add` but has not been pushed).
///    Any other count-behind failure returns [`SyncOutcome::ComparisonFailed`]
///    for the same reason. Only the spawn adapter folds either back into
///    `FetchOutcome::UpToDate`, which has no card to get wrong — the manual
///    `git_sync` result must not, or it resolves attention cards and clears
///    failure badges for a mesh nobody compared.
/// 5. **Clobber-check.** Compute [`primitives::ff_pull_blockers`] — the
///    locally dirty/untracked paths that the `HEAD..upstream`
///    fast-forward would overwrite, i.e. exactly the condition
///    `git pull --ff-only` refuses on. Non-empty →
///    `FetchedButDirty { new_commits, blocking_paths }`. Empty (which
///    includes a dirty tree whose edits/untracked files the incoming
///    commits never touch) → fall through to the pull, which git
///    applies cleanly while preserving those local changes. An
///    unreadable status/diff fails closed (skip). The gate sits HERE —
///    after the fetch, before the pull — because only the pull mutates
///    the working tree. Gating the fetch on dirt (the pre-2026-07-17
///    shape) starved the remote-tracking refs on any mesh whose root
///    checkout stayed dirty.
/// 6. **`git pull --ff-only --no-rebase`.** The explicit `--no-rebase`
///    defeats a user's global `pull.rebase=true`, which would
///    otherwise turn this into a rebase and write conflict markers
///    on a diverged history (issue #213). The pull is the *only*
///    point in the algorithm that mutates the local branch, so the
///    `FetchedButDirty` skip above exists to make sure this pull is
///    never asked to overwrite uncommitted work. It is not a blanket
///    "dirty tree" skip: a fast-forward whose changed paths don't touch
///    the local edits runs, and git preserves those edits.
///
/// **Steps 1-3 are factored into [`do_fetch_only`]** (issue #446) so
/// the PR-spawn fetch helper can reuse the open-repo + has-remote +
/// `git fetch` chain WITHOUT the `commits_behind` / `git pull` tail —
/// the PR-head fetch is a single-ref materialisation and must not
/// mutate the mesh's currently-checked-out branch as a side effect of
/// spawning a PR agent.
///
/// Caller responsibilities:
/// - Open the repo / resolve the remote / decide whether to narrow
///   the fetch. Both call sites have their own remote-resolution
///   logic (`fetch_origin` derives from `base_ref`; `git_sync` uses
///   the current branch's upstream).
/// - Map `SyncOutcome` to their contract shape. The shape difference
///   is load-bearing (the spawn path emits a `mesh-sync-warning`
///   event; the manual path returns a `GitSyncResult` to the
///   frontend), so we don't unify the wire types.
pub(crate) fn do_sync(
    host_path: &str,
    remote: &str,
    branch: Option<&str>,
    timeout: Duration,
) -> SyncOutcome {
    // Steps 1-3: open + has-remote + `git fetch`. The helper returns
    // the same `SyncOutcome` variants we would have returned inline,
    // so the early return is a literal rename of the old step ladder.
    if let Err(outcome) = do_fetch_only(host_path, remote, branch, timeout) {
        return outcome;
    }

    // Re-open the repo for steps 4-6. The cost is a stat walk — we
    // paid it once in `do_fetch_only` and would pay it again here, but
    // threading the open repo through the `Err` channel would couple
    // the helper to its two consumers' needs.
    let repo = match super::project::open(host_path) {
        Ok(r) => r,
        Err(e) => {
            // The fetch above completed, so the wire result must not claim
            // otherwise — see `RepoUnusable::fetch_completed`.
            return SyncOutcome::RepoUnusable {
                reason: e.to_string(),
                fetch_completed: true,
            };
        }
    };

    // Step 4: count how many commits the local branch is behind. No
    // upstream → treat as "nothing to pull" rather than an error.
    // Other `commits_behind_upstream` errors (perm denied on .git/HEAD,
    // corrupt object db, refdb lock contention) are real git2 errors
    // and get a `warn!` so on-call can grep for them; the old
    // `git_sync` did the same (pre-#274 used `warn!` unconditionally
    // for this arm). The `info!` for the benign "no upstream" case is
    // preserved so the noise floor on a typical spawn doesn't change.
    let new_commits = match commits_behind_upstream(&repo) {
        Ok(n) => n,
        Err(e) => {
            if e.starts_with("no upstream") {
                // The remote exists and was fetched, but this branch tracks
                // nothing, so there is no comparison to make. That is a
                // normal state for an unpushed branch — not an error, and not
                // evidence of being up to date either.
                tracing::info!(
                    "do_sync: no upstream to compare against ({}); nothing was compared",
                    e
                );
                return SyncOutcome::NoUpstream;
            }
            // A real git2 error, not the benign "no upstream" case. The fetch
            // already ran, so the refs are fresh — but "how far behind are we"
            // is unknown, and reporting `UpToDate` here would assert it is
            // zero. `ComparisonFailed` keeps that distinction on the wire.
            tracing::warn!(
                "do_sync: failed to count commits behind upstream ({}); fetch succeeded but the comparison is unverified",
                e
            );
            return SyncOutcome::ComparisonFailed { reason: e };
        }
    };
    if new_commits == 0 {
        return SyncOutcome::UpToDate;
    }

    // Step 5: skip the PULL (not the fetch — that already ran) only when
    // it would overwrite local working-tree changes. `git pull --ff-only`
    // does NOT refuse merely because the tree is dirty: it preserves local
    // edits and untracked files in paths the incoming commits do not
    // rewrite, and aborts only on a genuine path overlap. `ff_pull_blockers`
    // computes exactly that overlap (ADR 0033 — replacing the old blanket
    // "is the tree dirty?" gate, which blocked fast-forwards for irrelevant
    // changes such as untracked build artifacts or edits in unrelated
    // files). Fail-closed: if we can't read the status/diff we skip rather
    // than fast-forward into a state we couldn't prove safe.
    let blocking_paths = match crate::git::primitives::ff_pull_blockers(&repo) {
        Ok(paths) => paths,
        Err(reason) => {
            tracing::warn!(
                "do_sync: can't prove the ff-pull is safe on {} ({}); fetched, skipping pull",
                host_path,
                reason
            );
            return SyncOutcome::FetchedButDirty {
                new_commits,
                blocking_paths: Vec::new(),
            };
        }
    };
    if !blocking_paths.is_empty() {
        tracing::info!(
            "do_sync: {} is {} behind; fetched, skipping pull — local changes would be \
             overwritten at: {}",
            host_path,
            new_commits,
            blocking_paths.join(", ")
        );
        return SyncOutcome::FetchedButDirty {
            new_commits,
            blocking_paths,
        };
    }

    // Step 6: `git pull --ff-only --no-rebase`. The `--no-rebase` is
    // the load-bearing part of the issue-#213 fix: a user's global
    // `pull.rebase=true` would otherwise turn this into a rebase and
    // write conflict markers on a diverged history.
    //
    // **Timeout (issue #762):** `git pull` shares the half-open-connection
    // risk with `git fetch` (Step 4). Same `MANUAL_FETCH_TIMEOUT` bound.
    tracing::info!(
        "do_sync: running git pull --ff-only --no-rebase ({} new commit{} behind)",
        new_commits,
        if new_commits == 1 { "" } else { "s" }
    );
    let mut pull_builder = git_command();
    pull_builder
        .args(["pull", "--ff-only", "--no-rebase"])
        .current_dir(host_path);
    let pull_output = match run_command_with_timeout(pull_builder, "git pull", timeout) {
        Ok(o) => o,
        Err(e) => {
            // Timeout / spawn-failure / wait-failure on the pull — distinct
            // from `FetchedButDiverged` (pull ran and was rejected due to
            // real local divergence). The `advanced_ref()` predicate must
            // NOT fire here so the warm-pool doesn't see a phantom ref
            // advance (issue #762 review).
            return SyncOutcome::PullTimedOut {
                new_commits,
                reason: e,
            };
        }
    };
    if !pull_output.status.success() {
        let stderr = String::from_utf8_lossy(&pull_output.stderr);
        let trimmed = stderr.trim();
        tracing::warn!("do_sync: git pull --ff-only rejected: {}", trimmed);
        return SyncOutcome::FetchedButDiverged {
            new_commits,
            reason: if trimmed.is_empty() {
                "fast-forward rejected (likely local history diverged)".to_string()
            } else {
                trimmed.to_string()
            },
        };
    }

    SyncOutcome::Synced { new_commits }
}

/// The fetch-only half of [`do_sync`] (issue #446): open the repo,
/// has-remote, `git fetch`. Returns the same [`SyncOutcome`]
/// non-success variants [`do_sync`] would have returned at the same
/// step, so [`do_sync`] can early-return without re-implementing the
/// mapping. Returns `Ok(())` on a clean fetch.
///
/// **No dirty-check.** A fetch only writes `.git/FETCH_HEAD` and
/// `refs/remotes/*` — it never touches the working tree, so it is
/// always safe on a dirty checkout. The dirty gate lives in
/// [`do_sync`] Step 5, guarding only the `git pull` that follows.
/// (Pre-2026-07-17 the gate sat here, which meant a mesh whose root
/// checkout stayed dirty never updated its remote-tracking refs on
/// any path — and worktree nodes, which are cut from those refs, went
/// stale without bound.)
///
/// **Why this exists:** [`do_sync`]’s Step 6 (`git pull --ff-only
/// --no-rebase`) mutates the mesh's currently-checked-out branch. For
/// the PR-spawn fetch path ([`crate::git::worktree::provision::fetch_single_ref`]),
/// the only goal is to materialise a single ref into
/// `refs/remotes/origin/<head_ref>` so the worktree can be cut from
/// it — running `git pull` on the mesh's current branch is wasted
/// work (a few hundred ms of duplicate fast-forward on top of the
/// `fetch_origin` call a few lines earlier under the same per-Mesh
/// `sync_lock`), AND a behavioural surprise (the user's local `main`
/// advances as a side effect of spawning a PR agent). Factoring out
/// the fetch-only chain lets the PR-spawn path use the shared
/// algorithm without inheriting the pull tail.
///
/// **Note:** this helper does NOT pass a `--` separator to
/// `git fetch`. The branch is embedded into an explicit refspec whose
/// first character is `+`, so a `-`-prefixed value can never reach
/// git's option parser; the fetch-only caller ([`fetch_single_ref`])
/// additionally rejects `-`-prefixed refs up front — see that fn's doc.
pub(crate) fn do_fetch_only(
    host_path: &str,
    remote: &str,
    branch: Option<&str>,
    timeout: Duration,
) -> Result<(), SyncOutcome> {
    // Step 1: open the repo. If the path isn't a git repo, the helper
    // bails with the same `RepoUnusable` variant `do_sync` would have
    // returned inline.
    let repo = match super::project::open(host_path) {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(
                "do_fetch_only: path {} is not a usable git repo ({}); skipping",
                host_path,
                e
            );
            return Err(SyncOutcome::RepoUnusable {
                reason: e.to_string(),
                // Opened before the fetch ran — nothing has been fetched.
                fetch_completed: false,
            });
        }
    };

    // Step 2: skip if the remote is missing. A Mesh may be a purely
    // local repo (not yet pushed) and that's a valid state. Keep the
    // remote handle — we inspect its configured fetch refspecs below.
    let remote_handle = match repo.find_remote(remote) {
        Ok(r) => r,
        Err(_) => {
            tracing::info!(
                "do_fetch_only: {} has no '{}' remote; skipping",
                host_path,
                remote
            );
            return Err(SyncOutcome::SkippedNoRemote);
        }
    };

    // Step 3: `git fetch <remote> <refspec>`. Narrowing to a single
    // branch keeps cold-spawn latency down on repos with hundreds of
    // refs (the spawn-time call site always passes a branch; the
    // manual `git_sync` passes `None` for the all-refs default).
    //
    // The refspec is always explicit so the remote-tracking refs are
    // guaranteed to advance. A bare `git fetch <remote> <branch>` only
    // updates `refs/remotes/<remote>/<branch>` *opportunistically* —
    // when the remote's configured `remote.<r>.fetch` refspec covers
    // it. A remote wired URL-only (config written by hand or by
    // tooling, no fetch line at all — the 2026-07-17 pixelcache
    // incident) fetches into FETCH_HEAD and updates NOTHING: the sync
    // then reports "Already up to date" forever while worktree nodes
    // are cut from a frozen ref. The `+` prefix mirrors the default
    // refspec's force marker so a rewritten remote branch still
    // updates, and also guarantees a `-`-prefixed branch value can't
    // reach git's option parser.
    let refspec = match branch {
        Some(b) => format!("+refs/heads/{}:refs/remotes/{}/{}", b, remote, b),
        // All-refs fetch: honour the remote's own refspec config when it
        // has one (it may deliberately narrow or remap); supply the
        // standard glob only when the config is missing entirely.
        None if remote_handle
            .fetch_refspecs()
            .map(|r| r.is_empty())
            .unwrap_or(true) =>
        {
            format!("+refs/heads/*:refs/remotes/{}/*", remote)
        }
        None => String::new(),
    };
    drop(remote_handle);
    // **Timeout (issue #762):** `git fetch` can wedge indefinitely on a
    // half-open connection. `run_command_with_timeout` kills the child
    // and returns `Err` if it overruns `MANUAL_FETCH_TIMEOUT`. The wrapped
    // `FetchFailed { reason }` carries the timeout string to the toast
    // so the user can distinguish a network hang from a real fetch
    // failure.
    tracing::info!(
        "do_fetch_only: running git fetch {} {} in {}",
        remote,
        if refspec.is_empty() {
            "(configured refspecs)"
        } else {
            &refspec
        },
        host_path
    );
    let mut fetch_builder = git_command();
    fetch_builder.arg("fetch").arg(remote);
    if !refspec.is_empty() {
        fetch_builder.arg(&refspec);
    }
    fetch_builder.current_dir(host_path);
    let fetch_output = match run_command_with_timeout(fetch_builder, "git fetch", timeout) {
        Ok(o) => o,
        Err(e) => {
            tracing::warn!("do_fetch_only: {}", e);
            return Err(SyncOutcome::FetchFailed { reason: e });
        }
    };
    if !fetch_output.status.success() {
        let stderr = String::from_utf8_lossy(&fetch_output.stderr);
        let trimmed = stderr.trim();
        tracing::warn!(
            "do_fetch_only: git fetch {} {} failed: {}",
            remote,
            if refspec.is_empty() {
                "(configured refspecs)"
            } else {
                &refspec
            },
            trimmed
        );
        return Err(SyncOutcome::FetchFailed {
            reason: trimmed.to_string(),
        });
    }

    Ok(())
}

/// Wall-clock timeout for `git fetch` / `git pull` shell-outs in the
/// manual `git_sync` path. Sized for the all-refs manual fetch (a slow
/// refspec negotiation can take 7–36s on the project's 250-branch
/// remote); 5 minutes is generous headroom while still bounding
/// "stuck forever". The `gh auth token` and HTTP-client timeouts in
/// the GitHub service module are much shorter (30s) — `git fetch` is allowed
/// more headroom because the ref negotiation can dominate.
const MANUAL_FETCH_TIMEOUT: Duration = Duration::from_secs(300);

/// Wall-clock timeout for the spawn-time auto-sync (`fetch_origin`) and
/// for `git pull --ff-only` after a successful fetch. The spawn path has
/// a tight latency budget (`SpawnTimer` checkpoints, target ~2s cold
/// spawn) so 5 minutes is far too long — a wedged spawn-time fetch would
/// hold the per-Mesh `sync_lock` for the entire window with no UI
/// feedback. 30s matches the HTTP-client read timeout in
/// the GitHub service module's `sync` so a half-open connection
/// aborts at the same threshold from both directions (issue #762 review).
pub(crate) const SPAWN_FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a *spawn-path* caller waits for the per-Mesh sync lock before
/// giving up and proceeding from local HEAD. The lock's other holders are
/// the manual `git_sync` (up to [`MANUAL_FETCH_TIMEOUT`] for the fetch plus
/// the same again for the pull), another spawn's auto-sync (up to
/// [`SPAWN_FETCH_TIMEOUT`] × 2), and the prune's `fetch --prune`. 45s
/// comfortably covers the legitimate case (a healthy predecessor sync on a
/// slow remote — measured 7–36s on a 250-branch repo) while capping the
/// pathological one (a wedged manual sync holding the lock for minutes) at
/// well under the old unbounded wait. On timeout the spawn emits the
/// existing `mesh-sync-warning` toast and continues — ADR 0001's
/// best-effort contract.
pub(crate) const SPAWN_SYNC_LOCK_TIMEOUT: Duration = Duration::from_secs(45);

/// Derive the remote name from a configured `base_ref` string, if the
/// string form names one. Pure string parsing — no repo, no I/O — so
/// it can be unit-tested without a checkout. See issue #276 for the
/// full rationale.
///
/// Returns `Some(remote)` for:
///   - `origin/main`                 → `Some("origin")`
///   - `upstream/feature/auth`       → `Some("upstream")`
///   - `refs/remotes/origin/main`    → `Some("origin")`
///   - `refs/remotes/upstream/feat/x`→ `Some("upstream")`
///
/// Returns `None` for:
///   - `HEAD` / `FETCH_HEAD` / empty / whitespace-only
///     (caller falls back to `origin`)
///   - `refs/heads/main`             (caller looks up `branch.<name>.remote`)
///   - bare `main` / `develop`       (caller looks up `branch.<name>.remote`)
///
/// **Limitation:** a plain nested branch name like `feature/auth`
/// **can't be disambiguated from a remote-qualified form** without a
/// repo, so the parser mirrors [`parse_local_branch`](
/// ../commands/git.rs )'s heuristic and treats the first segment
/// as the remote — `parse_remote_for_base_ref("feature/auth")`
/// returns `Some("feature")`. In practice this is harmless: a
/// `feature` remote almost never exists, so `find_remote("feature")`
/// fails and `fetch_origin` falls through to `SkippedNoRemote`. The
/// buildmesh DB default (`origin/main`) and the common short forms
/// (`main`, `develop`, `origin/develop`) all resolve correctly.
/// Callers that need to disambiguate should use the full
/// `refs/heads/feature/auth` form for the local case or
/// `refs/remotes/<remote>/feature/auth` for the remote case.
/// `pub(crate)` so the background mesh sync (issue #2832) can name the remote
/// and the branch a permanent failure is about without re-deriving them.
pub(crate) fn parse_remote_for_base_ref(base_ref: &str) -> Option<String> {
    let trimmed = base_ref.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("HEAD")
        || trimmed.eq_ignore_ascii_case("FETCH_HEAD")
    {
        return None;
    }
    // refs/remotes/<remote>/<branch...> — remote is the first segment.
    if let Some(after) = trimmed.strip_prefix("refs/remotes/") {
        return after
            .split_once('/')
            .map(|(remote, _)| remote.to_string())
            .filter(|r| is_valid_remote_segment(r));
    }
    // refs/heads/<branch...> never names a remote in the string.
    if trimmed.starts_with("refs/heads/") {
        return None;
    }
    // Short form: `<remote>/<branch>` if it has a slash and the
    // leading segment looks like a remote. The first-segment heuristic
    // matches `parse_local_branch`'s inverse so the two stay
    // symmetric.
    trimmed
        .split_once('/')
        .filter(|(remote, rest)| !rest.is_empty() && is_valid_remote_segment(remote))
        .map(|(remote, _)| remote.to_string())
}

fn is_valid_remote_segment(s: &str) -> bool {
    !s.is_empty() && !s.eq_ignore_ascii_case("HEAD") && !s.eq_ignore_ascii_case("FETCH_HEAD")
}

/// Derive the *branch* portion of a configured `base_ref`, so the fetch can
/// be narrowed to a single refspec (`git fetch <remote> <branch>`) instead of
/// the default "fetch every remote branch". Pure string parsing — the mirror
/// of [`parse_remote_for_base_ref`], which extracts the remote half.
///
/// Why this matters for latency: the default `git fetch <remote>` negotiates
/// *all* remote refs. Buildmesh's branched-worktree mode pushes a branch per
/// agent node, so that ref count grows without bound and every cold spawn pays
/// for it (measured at 7–36s on a repo with ~250 refs). The worktree is always
/// cut from `base_ref`, so fetching only that one branch keeps the worktree
/// exactly as fresh while skipping the all-refs negotiation.
///
/// Returns `Some(branch)` for:
///   - `origin/main`                  → `Some("main")`
///   - `upstream/feature/auth`        → `Some("feature/auth")`
///   - `refs/remotes/origin/main`     → `Some("main")`
///   - `refs/heads/main`              → `Some("main")`
///   - bare `main` / `develop`        → `Some("main")` / `Some("develop")`
///
/// Returns `None` (caller falls back to a bare, all-refs `git fetch`) for:
///   - `HEAD` / `FETCH_HEAD` / empty / whitespace-only
///
/// Like its remote-parsing sibling, a plain nested name such as `feature/auth`
/// is treated as `<remote>/<branch>` (→ `Some("auth")`); harmless because the
/// remote lookup for `feature` then fails and the whole sync skips before any
/// fetch runs.
fn parse_branch_for_base_ref(base_ref: &str) -> Option<String> {
    let trimmed = base_ref.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("HEAD")
        || trimmed.eq_ignore_ascii_case("FETCH_HEAD")
    {
        return None;
    }
    if let Some(after) = trimmed.strip_prefix("refs/remotes/") {
        // refs/remotes/<remote>/<branch...> — branch is everything past the remote.
        return after
            .split_once('/')
            .map(|(_, branch)| branch.to_string())
            .filter(|b| !b.is_empty());
    }
    if let Some(branch) = trimmed.strip_prefix("refs/heads/") {
        return (!branch.is_empty()).then(|| branch.to_string());
    }
    // Short `<remote>/<branch>` form: drop the leading remote segment.
    if let Some((remote, rest)) = trimmed.split_once('/') {
        if !rest.is_empty() && is_valid_remote_segment(remote) {
            return Some(rest.to_string());
        }
    }
    // Bare branch name (`main`, `develop`): the whole string is the branch.
    Some(trimmed.to_string())
}

/// Look up the upstream remote configured for the current branch.
/// Used as a fallback when `base_ref` doesn't name a remote in its
/// string form (e.g. `refs/heads/main` or a bare `main`).
///
/// Mirrors the `branch.<name>.remote` lookup git itself uses for
/// `branch.<name>.merge`; we derive the remote from the upstream
/// refname (which is `refs/remotes/<remote>/<branch>`) rather than
/// shelling out, to keep the path git2-only and avoid a Windows
/// CreateProcess round-trip.
///
/// `pub(crate)` so the manual `git_sync` Tauri command (issue #274)
/// can resolve the configured upstream the same way `git fetch` with
/// no arguments used to, without having to shell out to `git config`.
pub(crate) fn current_branch_upstream_remote(repo: &git2::Repository) -> Option<String> {
    let head = repo.head().ok()?;
    // Detached HEAD has no branch to look up upstream for. `is_branch`
    // returns false on detached HEAD.
    if !head.is_branch() {
        return None;
    }
    let branch_name = head.shorthand().ok()?;
    let local_refname = format!("refs/heads/{}", branch_name);
    if let Ok(buf) = repo.branch_upstream_name(&local_refname) {
        // Format: refs/remotes/<remote>/<branch...>
        if let Some(remote) = buf
            .as_str()
            .ok()
            .and_then(|s| s.strip_prefix("refs/remotes/"))
            .and_then(|s| s.split_once('/'))
            .map(|(r, _)| r.to_string())
        {
            return Some(remote);
        }
    }
    // `branch_upstream_name` maps through the remote's fetch refspec, so a
    // URL-only remote (no `remote.<r>.fetch` config — 2026-07-17 pixelcache
    // incident) makes it error even though `branch.<b>.remote` is set. Read
    // the config key directly, exactly as `git pull` does.
    repo.config()
        .ok()?
        .get_string(&format!("branch.{}.remote", branch_name))
        .ok()
}

/// The upstream remote of the current branch, for the repository at
/// `host_path`.
///
/// The path-shaped door to [`current_branch_upstream_remote`] — the command
/// layer must not open a repository to answer this (issue #2526).
pub(crate) fn current_branch_upstream_remote_at(host_path: &str) -> Result<Option<String>, String> {
    let repo = super::primitives::open_at(host_path)
        .map_err(|e| format!("failed to open repo at {}: {}", host_path, e))?;
    Ok(current_branch_upstream_remote(&repo))
}

/// Fetch from the configured upstream and fast-forward the parent
/// **Mesh**'s current branch onto the remote tip.
///
/// This is the spawn-time auto-sync (issue #213, refined by #276, now
/// a thin wrapper over [`do_sync`] from issue #274). The wrapper's
/// job is purely the spawn-time-specific bit: derive the remote and
/// the fetch-narrowing branch from `base_ref`, then delegate the
/// shared algorithm to `do_sync` and translate `SyncOutcome` back to
/// the spawn-time `FetchOutcome` / `FetchError` contract.
///
/// The remote is derived from `base_ref` (issue #276), so a Mesh
/// configured with `base_ref = "upstream/main"` syncs against
/// `upstream` rather than the hardcoded `origin` that issue #213
/// used. The fall-back chain is:
/// 1. The string form of `base_ref` (e.g. `upstream/main` → `upstream`,
///    `refs/remotes/origin/main` → `origin`).
/// 2. The current branch's configured upstream
///    (`git config branch.<name>.remote`) — only reached when
///    `base_ref` is `refs/heads/<branch>` or a bare branch name.
/// 3. The literal string `"origin"` (preserves the issue #213
///    behaviour for `HEAD` / empty / detached cases).
///
/// The fetch is narrowed to a single branch (parsed from `base_ref`)
/// rather than the all-remote-refs default — on a repo with hundreds
/// of branches the all-refs negotiation dominates cold-spawn
/// latency. See [`parse_branch_for_base_ref`] for the narrow
/// rules and the call-out on the two deliberate behaviour deltas vs
/// an all-refs fetch.
///
/// **This function never blocks the spawn.** The caller (`spawn.rs`)
/// is expected to call it as a best-effort step and continue with
/// local-HEAD fallback on any outcome where the fetch itself failed
/// (the two `Err` variants) or where new commits couldn't be applied
/// to the working tree (`FetchedButDiverged`). The four "success" and
/// skip variants (`Synced`, `UpToDate`, `FetchedButDirty`,
/// `SkippedNoRemote`) all leave the spawn from at least as fresh a
/// ref as the fetch — the worktree node is current either way.
pub fn fetch_origin(project_root: &str, base_ref: &str) -> Result<FetchOutcome, FetchError> {
    let host_root = to_host_path(project_root);

    // Open the repo up-front so we can resolve the remote via the
    // branch's configured upstream. If the path isn't a git repo, we
    // map straight to `FetchError::RepoUnusable` — the same outcome
    // `do_sync` would produce internally if we let it open the path,
    // but doing it here keeps the remote-resolution bookkeeping on
    // the caller's side.
    let repo = match super::project::open(&host_root) {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(
                "fetch_origin: path {} is not a usable git repo ({}); skipping auto-sync",
                host_root,
                e
            );
            return Err(FetchError::RepoUnusable {
                reason: e.to_string(),
                // Opened before anything ran — no fetch has completed.
                fetch_completed: false,
            });
        }
    };

    // Three-tier remote resolution (issue #276).
    let remote_name = parse_remote_for_base_ref(base_ref)
        .or_else(|| current_branch_upstream_remote(&repo))
        .unwrap_or_else(|| "origin".to_string());

    // Narrow the fetch to the branch the worktree will be cut from
    // (issue #276's latency fix). `None` means all-refs.
    let fetch_branch = parse_branch_for_base_ref(base_ref);

    // Delegate to the shared helper. The mapping from `SyncOutcome`
    // back to `FetchOutcome` / `FetchError` is 1:1 — the variants
    // were chosen so the spawn-time contract is a literal rename.
    //
    // Uses [`SPAWN_FETCH_TIMEOUT`] (30s) instead of the manual-path
    // 5-min cap — a hung spawn-time fetch holds the per-Mesh sync_lock
    // for the duration; 30s matches the HTTP read timeout in
    // the GitHub service module (issue #762 review).
    let outcome = do_sync(
        &host_root,
        &remote_name,
        fetch_branch.as_deref(),
        SPAWN_FETCH_TIMEOUT,
    );
    Ok(match outcome {
        SyncOutcome::FetchedButDirty {
            new_commits,
            blocking_paths,
        } => FetchOutcome::FetchedButDirty {
            new_commits,
            blocking_paths,
        },
        SyncOutcome::SkippedNoRemote => FetchOutcome::SkippedNoRemote,
        SyncOutcome::UpToDate => FetchOutcome::UpToDate,
        // Same reasoning as `ComparisonFailed` below: the spawn path keeps
        // the behaviour it had when both of these folded into `UpToDate` —
        // the fetch ran, so `fetched_ok` stamps freshness, and no warning
        // toast is raised. The spawn path has no card to get wrong.
        SyncOutcome::NoUpstream => FetchOutcome::UpToDate,
        // The spawn-time contract keeps the behaviour it had when this folded
        // into `UpToDate`: fetch succeeded, so `fetched_ok` stamps freshness,
        // and no warning toast is raised. `ComparisonFailed` exists for the
        // MANUAL `git_sync` path, whose frontend turns a status into a
        // "Needs attention" card and a resolution — "Already up to date" there
        // would resolve cards for a mesh nobody compared. The spawn path has
        // no such consumer and no card to get wrong.
        SyncOutcome::ComparisonFailed { reason } => {
            tracing::warn!(
                "fetch_origin: {}; treating as up-to-date for the spawn path",
                reason
            );
            FetchOutcome::UpToDate
        }
        SyncOutcome::Synced { new_commits } => FetchOutcome::Synced { new_commits },
        SyncOutcome::FetchedButDiverged {
            new_commits,
            reason,
        } => FetchOutcome::FetchedButDiverged {
            new_commits,
            reason,
        },
        SyncOutcome::PullTimedOut {
            new_commits,
            reason,
        } => {
            // Treat the spawn-time pull timeout as a soft divergence:
            // commits ARE on the remote-tracking ref but the working tree
            // didn't fast-forward. The spawn proceeds from local HEAD
            // (same as a real divergence) and the caller surfaces a
            // warning toast.
            FetchOutcome::FetchedButDiverged {
                new_commits,
                reason,
            }
        }
        SyncOutcome::Busy { reason } => return Err(FetchError::Busy(reason)),
        SyncOutcome::FetchFailed { reason } => return Err(FetchError::FetchFailed(reason)),
        SyncOutcome::RepoUnusable {
            reason,
            fetch_completed,
        } => {
            return Err(FetchError::RepoUnusable {
                reason,
                // Carried through so the spawn path can still stamp the fetch
                // as having refreshed upstream — see `FetchError::fetched_ok`.
                fetch_completed,
            });
        }
    })
}

/// How many commits the current branch is behind its upstream. Shared by
/// `fetch_origin` (auto-sync) and the manual `git_sync` command to decide
/// whether a `git pull --ff-only` would do anything. Returns `Err` when there's
/// no upstream to compare against — both callers treat that as "nothing to pull".
pub(crate) fn commits_behind_upstream(repo: &git2::Repository) -> Result<u32, String> {
    let head_oid = repo
        .head()
        .map_err(|e| format!("Failed to read HEAD: {}", e))?
        .peel_to_commit()
        .map_err(|e| format!("HEAD is not a commit: {}", e))?
        .id();

    let branch_name = repo
        .head()
        .map_err(|e| format!("Failed to read HEAD: {}", e))?
        .shorthand()
        .map_err(|_| "HEAD is not on a branch".to_string())?
        .to_string();
    let upstream_oid = primitives::upstream_oid_for_branch(repo, &branch_name)
        .ok_or_else(|| format!("no upstream configured for refs/heads/{}", branch_name))?;

    let (_ahead, behind) = primitives::ahead_behind(repo, head_oid, upstream_oid)
        .map_err(|e| format!("graph_ahead_behind failed: {}", e))?;
    Ok(behind)
}

// ── Per-Mesh sync_lock wrappers (issues #652, #680, #709 consolidation) ────
//
// All four per-Mesh `git fetch` / `git pull --ff-only` shell-out sites
// (manual `git_sync`, spawn-time auto-sync, PR-spawn head fetch, worktree
// prune) now route through a `locked_*` helper. Two of those helpers
// live here (`locked_do_sync`, `locked_fetch_origin`); the other two
// (`locked_fetch_pr_head` in `git::worktree::provision`,
// `locked_prune_remote_tracking` in `commands::prune`) live with the
// underlying shell-out they wrap, not with the lock primitive. Each
// helper is the SINGLE point that calls
// `crate::git::sync_lock::with_mesh_sync_lock` for its underlying work,
// so the lock-acquisition shape is auditable in one place per site
// rather than scattered across `commands/git.rs`, `agent/spawn.rs`,
// `git/worktree/provision.rs`, and `commands/prune.rs`.
//
// The bare helpers (`do_sync`, `fetch_origin`, `fetch_single_ref`,
// `fetch_fork_head`, the prune shell-out) stay lock-free so their unit
// tests don't need to coordinate with the global lock map — the locked
// wrappers are tested separately (e.g.
// `git_sync_serializes_via_per_mesh_sync_lock_gh680`,
// `locked_fetch_pr_head_serializes_..._gh698`,
// `locked_prune_remote_tracking_serializes_..._gh709`).
//
// Lock-key choice: keyed on the mesh's DB-stored path (the form stored
// on `agent_nodes.path`) so the same row's contention map stays
// consistent — two callers for one Mesh row share one lock entry
// regardless of WSL vs host path remapping (the bare helpers internally
// re-map via `env::to_host_path`; the lock key stays as the DB string).
// The worktree prune is the exception — it keys on the worktree's own
// path (see `commands::prune::locked_prune_remote_tracking` for the
// rationale), so it uses a different lock entry than the mesh-scoped
// helpers here.

/// Wrap `do_sync` (the fetch+ff-pull algorithm) in the per-Mesh sync lock.
///
/// Issue #680 — manual `git_sync` Tauri command's inline wrap consolidated
/// here so the lock-acquisition shape is identical to the spawn-time
/// auto-sync's `locked_fetch_origin` and the PR-spawn's
/// `locked_fetch_pr_head`. Keyed on `mesh_path` (the DB-stored canonical
/// form, NOT `host_path`).
pub(crate) fn locked_do_sync(
    mesh_path: &str,
    host_path: &str,
    remote: &str,
    branch: Option<&str>,
) -> SyncOutcome {
    // Issue #2969: coalesce onto an in-flight sync for this repository
    // instead of queueing a second fetch behind it, and admit through the
    // fetch gate as foreground work. The gate wait is bounded at twice
    // the manual fetch timeout; a caller still turned away reports
    // `Busy` rather than running an over-cap fetch.
    let outcome = crate::git::sync_lock::with_mesh_sync_lock_coalesced(mesh_path, || {
        let Some(_permit) = crate::git::fetch_gate::global_gate().acquire(
            crate::git::fetch_gate::FetchPriority::Foreground,
            Duration::from_secs(600),
        ) else {
            return SyncOutcome::Busy {
                reason: "another fetch is already running; try Sync again in a moment".to_string(),
            };
        };
        do_sync(host_path, remote, branch, MANUAL_FETCH_TIMEOUT)
    });
    // Stamp the per-Mesh fetch-freshness registry so a spawn shortly after
    // a manual Sync click skips its own fetch (the user just synced — the
    // refs can't be fresher). Keyed on `mesh_path`, matching the lock key.
    if !matches!(outcome, SyncOutcome::Busy { .. }) {
        stamp_fetch_freshness(mesh_path, &outcome.fetched_ok());
    }
    outcome
}

/// Wrap `fetch_origin` (the spawn-time auto-sync) in the per-Mesh sync lock
/// AND run it on a blocking thread. Issue #652 — spawn-time auto-sync's
/// inline `tokio::task::spawn_blocking` + `with_mesh_sync_lock` wrap
/// consolidated here so the lock-acquisition shape is identical to the
/// manual `git_sync`'s `locked_do_sync` and the PR-spawn's
/// `locked_fetch_pr_head`.
///
/// The blocking-thread boundary moves with the wrap: a `git fetch` shell-out
/// would otherwise pin a tokio worker for the duration of the network
/// round-trip, so the consolidation can't drop the `spawn_blocking`. The
/// `JoinError → FetchError::FetchFailed` mapping mirrors the prior inline
/// behaviour at `agent::spawn::spawn_agent_inner` (#652) so the spawn path's
/// error contract is unchanged.
pub async fn locked_fetch_origin(
    mesh_path: String,
    base_ref: String,
) -> Result<FetchOutcome, FetchError> {
    tokio::task::spawn_blocking(move || {
        // Bounded wait (not the unbounded `with_mesh_sync_lock`): the
        // spawn path must never queue for minutes behind a wedged manual
        // sync — see [`SPAWN_SYNC_LOCK_TIMEOUT`]. A `None` (lock still
        // held at the deadline) maps to `FetchFailed`, which the spawn
        // orchestrator already surfaces as a non-fatal `mesh-sync-warning`
        // toast and then proceeds from local HEAD (ADR 0001).
        crate::git::sync_lock::try_with_mesh_sync_lock_timeout_coalesced(
            &mesh_path,
            SPAWN_SYNC_LOCK_TIMEOUT,
            || {
                // Issue #2969: the leader admits through the fetch gate
                // as foreground work; joiners coalesce onto its result
                // instead of queueing a duplicate fetch for this mesh.
                let Some(_permit) = crate::git::fetch_gate::global_gate().acquire(
                    crate::git::fetch_gate::FetchPriority::Foreground,
                    SPAWN_SYNC_LOCK_TIMEOUT,
                ) else {
                    return Err(FetchError::Busy(format!(
                        "fetch capacity limit reached (waited {}s)",
                        SPAWN_SYNC_LOCK_TIMEOUT.as_secs()
                    )));
                };
                fetch_origin(&mesh_path, &base_ref)
            },
        )
        .inspect(|inner| {
            // Stamp the per-Mesh fetch-freshness registry from the bounded-
            // wait's outcome (ADR 0020): a spawn that won the lock and ran
            // the fetch must record both attempt + (when reached) success,
            // matching the policy `stamp_fetch_freshness` enforces. The error
            // arm is consulted too — a repo that became unopenable after a
            // completed fetch still refreshed upstream. Busy means no fetch
            // ran, so stamp nothing (no attempt, no backoff side effect).
            let busy = matches!(inner, Err(FetchError::Busy(_)));
            if !busy {
                stamp_fetch_freshness(&mesh_path, &fetched_ok_of(inner));
            }
        })
        .unwrap_or_else(|| {
            tracing::warn!(
                "locked_fetch_origin: gave up waiting {}s for the mesh sync lock on {}; \
                 spawning from local HEAD",
                SPAWN_SYNC_LOCK_TIMEOUT.as_secs(),
                mesh_path
            );
            // Bounded-timeout path: stamp the attempt so the background
            // worker backs off, but NOT a success — the spawn-time skip
            // stays conservative because we never actually ran a fetch.
            crate::git::fetch_freshness::note_attempt(&mesh_path);
            Err(FetchError::FetchFailed(format!(
                "another sync for this mesh is still running (waited {}s)",
                SPAWN_SYNC_LOCK_TIMEOUT.as_secs(),
            )))
        })
    })
    .await
    .unwrap_or_else(|e| {
        tracing::warn!("locked_fetch_origin: sync task panicked: {}", e);
        Err(FetchError::FetchFailed(format!(
            "sync task panicked: {}",
            e
        )))
    })
}

/// Synchronous core of [`locked_fetch_origin`] — the per-Mesh-locked
/// spawn-style auto-sync, callable from an already-blocking context (the
/// background mesh-sync pass in the pool worker module runs on its own OS
/// thread, so the async wrapper's `spawn_blocking` offload would be
/// pointless there). Follows the `*_blocking` core + thin async wrapper
/// convention (see *Command Threading* in the knowledge primer).
///
/// Issue #2969 admission: background work never queues. It takes a
/// background fetch-gate slot only if one is free and no foreground
/// caller is waiting, and it coalesces with a zero wait — if a sync
/// for this repository is already in flight the worker defers to the
/// next tick instead of parking its thread behind a fetch it would
/// only duplicate. A deferral is `FetchError::Busy` and stamps
/// nothing, so the next tick retries at once.
/// Stamps the per-Mesh fetch-freshness registry on every call: the attempt
/// unconditionally (so the background worker rate-limits retries when
/// offline), the success only when the fetch actually reached the remote
/// (so the spawn-time skip never trusts a failed sync).
pub fn locked_fetch_origin_blocking(
    mesh_path: &str,
    base_ref: &str,
) -> Result<FetchOutcome, FetchError> {
    let Some(_permit) = crate::git::fetch_gate::global_gate()
        .try_acquire(crate::git::fetch_gate::FetchPriority::Background)
    else {
        return Err(FetchError::Busy(
            "background fetch deferred: fetch concurrency limit reached".to_string(),
        ));
    };
    match crate::git::sync_lock::try_with_mesh_sync_lock_timeout_coalesced(
        mesh_path,
        Duration::ZERO,
        || fetch_origin(mesh_path, base_ref),
    ) {
        Some(inner) => {
            stamp_fetch_freshness(mesh_path, &fetched_ok_of(&inner));
            inner
        }
        None => Err(FetchError::Busy(
            "another sync for this mesh is already running; background sync deferred".to_string(),
        )),
    }
}

/// Stamp the per-Mesh fetch-freshness registry from a sync outcome's
/// `fetched_ok()` predicate. Both locked sync wrappers funnel through this
/// so the policy ("attempt unconditionally; success only when the fetch
/// actually reached the remote") lives in one place — a future
/// "consider fetched_only_after_full_pull as success" change is one-line,
/// not two.
fn stamp_fetch_freshness(mesh_path: &str, fetched_ok: &bool) {
    crate::git::fetch_freshness::note_attempt(mesh_path);
    if *fetched_ok {
        crate::git::fetch_freshness::note_success(mesh_path);
        // Issue #2832: a fetch that reached the remote proves that a
        // recorded permanent failure may not describe this Mesh any more —
        // the remote now has the branch, or the credentials work. The pause is
        // over, so the next background sync runs on the normal schedule
        // instead of waiting out a backoff that does not apply.
        crate::git::fetch_failure::record_success(mesh_path);
    }
}

/// Did the fetch complete, on either arm of a spawn-time sync?
///
/// Both locked wrappers need this, and getting it wrong on the error arm
/// stamps a mesh stale after a fetch that had succeeded — so the answer lives
/// in one place rather than being re-derived (and mis-defaulted) at each call
/// site. Each arm's own `fetched_ok` carries the detail: `FetchOutcome` for a
/// completed sync, `FetchError` for the case where the repo became unopenable
/// after the fetch had already run.
fn fetched_ok_of(result: &Result<FetchOutcome, FetchError>) -> bool {
    result
        .as_ref()
        .map_or_else(FetchError::fetched_ok, FetchOutcome::fetched_ok)
}

#[cfg(test)]
#[path = "fetch_origin_tests.rs"]
mod fetch_origin_tests;

#[cfg(test)]
mod tests {
    use super::*;

    // Issue #276 — parse_remote_for_base_ref (pure string parser).
    // The integration tests in fetch_origin_tests.rs exercise the
    // end-to-end fetch path; these cover the parser edge cases
    // (HEAD / empty / refs/heads / nested branch / whitespace)
    // without needing a git repo.

    #[test]
    fn parse_remote_accepts_origin_slash_main() {
        assert_eq!(
            parse_remote_for_base_ref("origin/main"),
            Some("origin".to_string()),
        );
    }

    #[test]
    fn parse_remote_accepts_upstream_slash_branch() {
        assert_eq!(
            parse_remote_for_base_ref("upstream/feature/auth"),
            Some("upstream".to_string())
        );
        assert_eq!(
            parse_remote_for_base_ref("origin/release/v1.0"),
            Some("origin".to_string())
        );
    }

    #[test]
    fn parse_remote_accepts_refs_remotes_form() {
        assert_eq!(
            parse_remote_for_base_ref("refs/remotes/origin/main"),
            Some("origin".to_string())
        );
        assert_eq!(
            parse_remote_for_base_ref("refs/remotes/upstream/feature/auth"),
            Some("upstream".to_string())
        );
    }

    #[test]
    fn parse_remote_returns_none_for_refs_heads_form() {
        // `refs/heads/<branch>` never names a remote in the string;
        // the caller must look up `branch.<name>.remote`.
        assert_eq!(parse_remote_for_base_ref("refs/heads/main"), None);
        assert_eq!(parse_remote_for_base_ref("refs/heads/feature/auth"), None);
    }

    #[test]
    fn parse_remote_returns_none_for_bare_branch_name() {
        // A bare `main` / `develop` could be either a remote-qualified
        // ref (without the prefix) or a local branch. Without a repo
        // we can't disambiguate, so we return None and the caller
        // falls back to `branch.<current>.remote` or `origin`.
        assert_eq!(parse_remote_for_base_ref("main"), None);
        assert_eq!(parse_remote_for_base_ref("develop"), None);
    }

    #[test]
    fn parse_remote_treats_nested_branch_first_segment_as_remote() {
        // `feature/auth` is ambiguous: a remote `feature` with branch
        // `auth`, or a local branch `feature/auth`. We mirror
        // `parse_local_branch`'s heuristic and assume the first
        // segment is the remote. In practice this is harmless — a
        // `feature` remote almost never exists, so the caller falls
        // through to `SkippedNoRemote` and the spawn proceeds from
        // local HEAD.
        assert_eq!(
            parse_remote_for_base_ref("feature/auth"),
            Some("feature".to_string())
        );
    }

    #[test]
    fn parse_remote_rejects_head_and_empty() {
        assert_eq!(parse_remote_for_base_ref("HEAD"), None);
        assert_eq!(parse_remote_for_base_ref("head"), None);
        assert_eq!(parse_remote_for_base_ref("FETCH_HEAD"), None);
        assert_eq!(parse_remote_for_base_ref(""), None);
        assert_eq!(parse_remote_for_base_ref("   "), None);
    }

    #[test]
    fn parse_remote_trims_whitespace() {
        assert_eq!(
            parse_remote_for_base_ref("  upstream/main  "),
            Some("upstream".to_string())
        );
    }

    // parse_branch_for_base_ref — the branch half, used to narrow the fetch
    // refspec to a single branch (latency fix). Mirrors the remote-parser
    // cases above so the two stay symmetric.

    #[test]
    fn parse_branch_accepts_short_remote_form() {
        // The buildmesh DB default and the upstream variant.
        assert_eq!(
            parse_branch_for_base_ref("origin/main"),
            Some("main".to_string())
        );
        assert_eq!(
            parse_branch_for_base_ref("upstream/develop"),
            Some("develop".to_string())
        );
    }

    #[test]
    fn parse_branch_keeps_slashes_in_nested_branch() {
        // "upstream/feature/auth" — remote is `upstream`, branch keeps its slashes.
        assert_eq!(
            parse_branch_for_base_ref("upstream/feature/auth"),
            Some("feature/auth".to_string())
        );
        assert_eq!(
            parse_branch_for_base_ref("origin/release/v1.0"),
            Some("release/v1.0".to_string())
        );
    }

    #[test]
    fn parse_branch_accepts_refs_forms() {
        assert_eq!(
            parse_branch_for_base_ref("refs/remotes/origin/main"),
            Some("main".to_string())
        );
        assert_eq!(
            parse_branch_for_base_ref("refs/remotes/upstream/feature/auth"),
            Some("feature/auth".to_string())
        );
        assert_eq!(
            parse_branch_for_base_ref("refs/heads/main"),
            Some("main".to_string())
        );
        assert_eq!(
            parse_branch_for_base_ref("refs/heads/feature/auth"),
            Some("feature/auth".to_string())
        );
    }

    #[test]
    fn parse_branch_accepts_bare_branch_name() {
        // A bare `main` is the branch itself; the remote comes from the
        // caller's fallback chain (branch.<current>.remote / origin).
        assert_eq!(parse_branch_for_base_ref("main"), Some("main".to_string()));
        assert_eq!(
            parse_branch_for_base_ref("develop"),
            Some("develop".to_string())
        );
    }

    #[test]
    fn parse_branch_returns_none_for_head_and_empty() {
        // No branch to narrow to → caller falls back to a bare all-refs fetch.
        assert_eq!(parse_branch_for_base_ref("HEAD"), None);
        assert_eq!(parse_branch_for_base_ref("FETCH_HEAD"), None);
        assert_eq!(parse_branch_for_base_ref(""), None);
        assert_eq!(parse_branch_for_base_ref("   "), None);
    }

    #[test]
    fn parse_branch_trims_whitespace() {
        assert_eq!(
            parse_branch_for_base_ref("  origin/main  "),
            Some("main".to_string())
        );
    }
}
