//! Cline session-ID capture from the local SQLite store.
//!
//! Cline 3.x self-assigns session IDs of the form `<epochms>_<5 chars>` (for
//! example `1789757012702_7of3e`, captured by the issue #1769 research
//! against a locally installed `cline 3.0.62`). The TUI never prints that
//! ID live — it only surfaces it inside the end-of-run summary, so the PTY
//! UUID regex in `session_capture` cannot bind a fresh spawn. Capture runs
//! from [`Cline::after_fresh_spawn`] against the authoritative store at
//! `<cline home>/data/db/sessions.db` (issue #1769) instead.
//!
//! ## Why SQLite and not the on-disk `~/.cline/data/sessions/<id>/` tree?
//!
//! The on-disk tree is only written after the first user message lands, and
//! `cwd` is not part of the directory name. The SQLite `sessions` row is
//! written when the TUI starts and carries the exact `cwd` plus an
//! `interactive` flag, which gives us both the freshness gate (row creation
//! timestamp) and the directory match (the `cwd` column) without ever
//! walking the tree. The `~/.cline/data/sessions/<id>/` fallback only
//! applies in `find_historic_id_for_directory` when SQLite is missing or
//! corrupt (the issue #1769 research confirmed both paths surface the same
//! IDs).
//!
//! ## Fresh-spawn capture
//!
//! [`start_capture_poller`] runs a short retry loop over the SQLite store
//! until either a row created at or after `spawn_epoch_ms -
//! CAPTURE_SKEW_MS` appears for the spawn directory, or the retry budget
//! is exhausted. A captured ID is written via
//! `db::set_cli_session_id_if_missing` so a later (more authoritative)
//! capture cannot be clobbered.
//!
//! ## Historic recovery
//!
//! [`find_historic_id_for_directory`] reads the same SQLite store without
//! a spawn-anchor window when called by the suspended-session sweep
//! (`services::session_recovery` → `db::recover_suspended_cli_session_id`).
//! The session_recovery helper applies its own clock-skew and
//! spawn-window rules — this function only owns the SQLite read and the
//! session-id validity check.
//!
//! ## Session-ID shape
//!
//! Cline session ids carry the spawn epoch ms in the leading digits, which
//! makes the freshness gate a `split_once('_')` away — no ISO-string
//! parsing. Two shapes are observed against a real
//! `~/.cline/data/db/sessions.db` (round 1 review):
//!
//! - `<13digit_epoch>_<5 base36 chars>` — legacy form
//!   (`1789757012702_7of3e`).
//! - `session_<13digit_epoch>_<5 or 6 base36 chars>` — current form
//!   (`session_1789901791099_yrvad`).
//!
//! Subagent rows are shaped
//! `session_<parent_epoch>_<parent_suffix>__agent_<subagent_epoch>_<subagent_suffix>`
//! (`session_1789767699203_rfzyx__agent_1789771309502_ctlfb6`). A
//! Buildmesh node always resumes the **root** conversation, so subagent
//! ids are rejected: they are not the conversation the user opened, and
//! `--id <subagent_id>` does not resume cleanly.
//!
//! `is_cline_session_id` pins the two acceptable root shapes and rejects
//! subagent ids, partial writes, and any other pattern so the DB
//! predicate stays tight.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use crate::models::EnvType;

/// Wall-clock ms subtracted from spawn time so a TUI that minted the row
/// a few ms before we sampled still matches. Must stay small: a large
/// window would admit a session the user closed seconds earlier in the
/// same directory.
pub const CAPTURE_SKEW_MS: i64 = 2_000;

pub const RETRY_DELAYS_MS: &[u64] = &[400, 800, 1_600, 2_500, 4_000];

const EXTENDED_POLL_DELAY_MS: u64 = 10_000;
const EXTENDED_POLL_COUNT: usize = 30;

/// One Cline session row, in the shape the SQLite `sessions` table
/// exposes (round 1 review). The fields we read are exactly what the
/// capture and recovery helpers need; `created_ms` is derived from the
/// session_id itself (the leading epoch ms), not from the
/// `started_at` ISO column — that lets us drop the ISO parser entirely
/// and keeps the freshness gate a `split_once('_')` away.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedSession {
    pub session_id: String,
    pub cwd: String,
    pub created_ms: i64,
    pub interactive: bool,
}

/// Strip Cline's optional `session_` prefix and reject subagent ids in
/// one shot. Returns the bare `<epoch>_<suffix>` token for downstream
/// epoch parsing, or `None` if the id is malformed or a subagent.
fn root_id_token(id: &str) -> Option<&str> {
    let trimmed = id.strip_prefix("session_").unwrap_or(id);
    if trimmed.contains("__agent_") {
        return None;
    }
    Some(trimmed)
}

/// Validate a Cline session id (round 1 review). Accepts the legacy
/// `<13digit>_<5 base36>` shape and the current
/// `session_<13digit>_<5 or 6 base36>` shape; rejects subagent ids, partial
/// writes, and any other pattern. The leading epoch is at least 13
/// digits (year 2026+) so a 10-digit legacy epoch or a 0-prefixed
/// placeholder never binds a node.
pub fn is_cline_session_id(id: &str) -> bool {
    let Some(token) = root_id_token(id) else {
        return false;
    };
    let Some((epoch, suffix)) = token.split_once('_') else {
        return false;
    };
    if epoch.len() < 13 || !epoch.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    if !matches!(suffix.len(), 5 | 6)
        || !suffix
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
    {
        return false;
    }
    epoch.parse::<i64>().is_ok()
}

/// Extract the spawn epoch ms embedded in a Cline session id. The
/// `session_id` always starts with `<digits>_<suffix>` (optionally
/// `session_<digits>_<suffix>`); this returns the leading `<digits>`
/// parsed as `i64` for any input that survives the structural shape
/// check. The round-1 reviewer flagged that this did not also gate on
/// [`is_cline_session_id`] — that gate now applies, so an id like
/// `12345_invalid` (wrong suffix length) returns `None`. The freshness
/// comparator downstream still treats `None` as "no match", so the
/// behaviour is the same as the original docstring claim for every
/// row that the SQLite read actually surfaces (the SQL filter
/// `interactive = 1` plus the `__agent_` exclusion pre-narrows the
/// set to ids that *do* pass [`is_cline_session_id`]). Used as the
/// freshness gate in the SQLite read — the leading epoch ms is
/// authoritative for spawn ordering, so a freshly spawned TUI can be
/// matched without parsing the ISO `started_at` column.
pub fn session_id_epoch_ms(id: &str) -> Option<i64> {
    if !is_cline_session_id(id) {
        return None;
    }
    let token = root_id_token(id)?;
    let epoch = token.split_once('_')?.0;
    epoch.parse::<i64>().ok()
}

/// Pick the session ID to store for a freshly spawned node.
///
/// Round 3 review: a Cline fresh-capture has no hook to disambiguate
/// (issue #1770 / #1775 are still pending), so the SQL read is the
/// only path. Two nodes spawned in the same `cwd` inside the 2 s skew
/// window can both see the newest row and bind it — that cross-wires
/// their `cli_session_id` so the second resume returns the first
/// conversation. The AGY fresh path (which has a hook as the primary
/// disambiguator) still refuses to bind when the SQLite read returns
/// multiple viable candidates, and so does the Cline historic path
/// (`services::session_recovery::select_recovery_identity`). The
/// fresh path here now follows the same rule — `Some(_)` requires
/// exactly one viable row. Multiple viable rows or zero rows both
/// return `None`; the user can retry the spawn or the agent node
/// stays suspended.
pub fn select_id_for_directory<'a>(
    sessions: &'a [ListedSession],
    spawn_directory: &str,
    created_not_before_ms: i64,
) -> Option<&'a str> {
    let viable: Vec<&ListedSession> = sessions
        .iter()
        .filter(|s| is_cline_session_id(&s.session_id))
        .filter(|s| s.interactive)
        .filter(|s| crate::env::directories_match(&s.cwd, spawn_directory))
        .filter(|s| s.created_ms >= created_not_before_ms)
        .collect();
    match viable.len() {
        1 => Some(viable[0].session_id.as_str()),
        _ => None,
    }
}

/// List interactive root sessions whose embedded epoch ms is at or
/// after `created_not_before_ms`. The freshness gate operates on the
/// leading epoch ms in `session_id` (round 1 review) — Cline always
/// mints the id at TUI start, so the id's epoch and the row's
/// `started_at` carry the same instant, and avoiding the ISO column
/// keeps the freshness check a `split_once('_')` away.
/// Directory matching stays in Rust so slash/case rules can apply
/// uniformly across Windows, WSL, and macOS/Linux spawn paths. The
/// `LIMIT 200` is a safety net for a corrupted store that mints a row
/// per millisecond; the freshness floor (`created_ms >=
/// created_not_before_ms`) filters older rows in Rust after the SQL
/// returns its top-200 by rowid.
pub fn list_recent_interactive_sessions(
    conn: &Connection,
    created_not_before_ms: i64,
) -> Result<Vec<ListedSession>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT session_id, cwd, interactive \
             FROM sessions \
             WHERE interactive = 1 \
               AND session_id NOT LIKE '%__agent_%' \
             ORDER BY rowid DESC \
             LIMIT 200",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let interactive: i64 = row.get(2)?;
            let session_id: String = row.get(0)?;
            let cwd: String = row.get(1)?;
            let created_ms = session_id_epoch_ms(&session_id).unwrap_or(0);
            Ok(ListedSession {
                session_id,
                cwd,
                created_ms,
                interactive: interactive != 0,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .filter(|s| s.created_ms >= created_not_before_ms)
        .collect())
}

/// Bounded read for historic recovery: list interactive root sessions
/// whose embedded epoch ms is inside the issue #1224 / issue #1769
/// spawn window. Round 3 review: the time predicate MUST live in SQL
/// before any result selection — the opencode sibling module (issue
/// #1294 follow-up) hit a real bug where a global `LIMIT 50` over
/// every project's rows hid the wanted row. Cline has the same shape:
/// the embedded epoch lives inside `session_id`, so we convert the
/// millisecond bounds to ISO 8601 strings (the schema stores
/// `started_at TEXT` in ISO 8601 with `.fffZ` suffix) and compare in
/// SQL via lexicographic ordering. ISO 8601 with consistent format
/// sorts by absolute time. The upper bound falls back to a sentinel
/// (`9999-12-31T23:59:59.999Z`) for the legacy `i64::MAX` open-ended
/// window — `chrono::DateTime::from_timestamp_millis(i64::MAX)` returns
/// `None`, so we cannot just pass the raw ms.
///
/// Round 4 review: the original sentinel branch applied `LIMIT 500`
/// even on the open-ended upper bound, which would let 500 newer
/// interactive rows hide the target. We drop `LIMIT` when the upper
/// bound is the sentinel (no real ceiling). The `LIMIT 500` only kicks
/// in when `recorded_start=true` and we already constrained the upper
/// bound to `anchor_ms + INITIAL_SPAWN_WINDOW_MS`; that's a small,
/// realistic ceiling where 500 is generous headroom.
pub fn list_sessions_in_window(
    conn: &Connection,
    not_before: i64,
    not_after: i64,
) -> Result<Vec<ListedSession>, String> {
    let not_before_iso =
        ms_to_iso8601(not_before).ok_or_else(|| "not_before ms out of ISO range".to_string())?;
    let not_after_iso =
        ms_to_iso8601(not_after).unwrap_or_else(|| "9999-12-31T23:59:59.999Z".to_string());
    let open_ended = ms_to_iso8601(not_after).is_none();
    let sql = if open_ended {
        "SELECT session_id, cwd, interactive \
         FROM sessions \
         WHERE interactive = 1 \
           AND session_id NOT LIKE '%__agent_%' \
           AND started_at >= ?1 \
           AND started_at <= ?2 \
         ORDER BY rowid DESC"
    } else {
        "SELECT session_id, cwd, interactive \
         FROM sessions \
         WHERE interactive = 1 \
           AND session_id NOT LIKE '%__agent_%' \
           AND started_at >= ?1 \
           AND started_at <= ?2 \
         ORDER BY rowid DESC \
         LIMIT 500"
    };
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([&not_before_iso, &not_after_iso], |row| {
            let interactive: i64 = row.get(2)?;
            let session_id: String = row.get(0)?;
            let cwd: String = row.get(1)?;
            let created_ms = session_id_epoch_ms(&session_id).unwrap_or(0);
            Ok(ListedSession {
                session_id,
                cwd,
                created_ms,
                interactive: interactive != 0,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// Convert Unix epoch milliseconds to an ISO 8601 string Cline uses
/// for `started_at` (format `YYYY-MM-DDTHH:MM:SS.fffZ`). Lexicographic
/// comparison of these strings orders by absolute time, which is what
/// the SQL time predicate relies on. Returns `None` for pre-1970 or
/// far-future values (millis outside `i64` chrono range — callers
/// should use a sentinel string for the open-ended upper bound).
fn ms_to_iso8601(ms: i64) -> Option<String> {
    use chrono::{DateTime, Utc};
    let dt: DateTime<Utc> = DateTime::<Utc>::from_timestamp_millis(ms)?;
    Some(dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

/// Historic startup recovery entry point used by the Cline adapter.
/// Reads `<cline home>/data/db/sessions.db` (issue #1769) and selects the
/// best fit for `spawn_path` (also the directory we match against
/// `sessions.cwd`) inside the spawn window. Mirrors
/// [`crate::services::opencode_session::find_historic_id_for_directory`].
///
/// Uses [`crate::env::cline_db_path_for_host`] rather than the raw env
/// helper so a Windows Buildmesh driving a WSL Cline still opens the
/// guest-side store via the `\\wsl$\…` UNC path — passing the raw
/// POSIX path to `Connection::open` would fail with "no such file"
/// on the host.
pub(crate) fn find_historic_id_for_directory(
    env_type: EnvType,
    spawn_path: &str,
    anchor_ms: i64,
    recorded_start: bool,
) -> Option<String> {
    let db_path = crate::env::cline_db_path_for_host(env_type, spawn_path)?;
    find_historic_id_for_db_path(&db_path, spawn_path, anchor_ms, recorded_start)
}

pub(crate) fn find_historic_id_for_db_path(
    db_path: &Path,
    spawn_directory: &str,
    anchor_ms: i64,
    recorded_start: bool,
) -> Option<String> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let cutoff = anchor_ms.saturating_sub(crate::services::session_recovery::CLOCK_SKEW_MS);
    let not_after = if recorded_start {
        anchor_ms.saturating_add(crate::services::session_recovery::INITIAL_SPAWN_WINDOW_MS)
    } else {
        i64::MAX
    };
    let candidates = list_sessions_in_window(&conn, cutoff, not_after)
        .ok()?
        .into_iter()
        .filter(|candidate| {
            is_cline_session_id(&candidate.session_id)
                && crate::env::directories_match(&candidate.cwd, spawn_directory)
        });
    crate::services::session_recovery::select_recovery_identity(
        candidates.map(|candidate| (candidate.session_id, candidate.created_ms)),
        anchor_ms,
        recorded_start,
    )
}

/// Read the SQLite store once and pick a session id for the spawn
/// directory. Returns `None` when (a) the store is missing — Cline has
/// not yet flushed its first row, the caller should retry — or (b) no
/// matching row exists.
fn try_capture_from_db_path(
    db_path: &Path,
    spawn_directory: &str,
    created_not_before_ms: i64,
) -> Option<String> {
    if !db_path.exists() {
        return None;
    }
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let sessions = list_recent_interactive_sessions(&conn, created_not_before_ms).ok()?;
    select_id_for_directory(&sessions, spawn_directory, created_not_before_ms).map(str::to_string)
}

#[derive(Debug, PartialEq, Eq)]
enum CaptureAttempt {
    AlreadyStored,
    NotFound,
    Stored(String),
}

fn capture_attempt(
    node_id: i64,
    db_path: &Path,
    spawn_directory: &str,
    created_not_before_ms: i64,
) -> Result<CaptureAttempt, String> {
    if crate::db::cli_session_id_present(node_id).map_err(|error| error.to_string())? {
        crate::agent::process::PROCESS_REGISTRY.mark_cli_session_id_known(node_id);
        return Ok(CaptureAttempt::AlreadyStored);
    }
    let Some(id) = try_capture_from_db_path(db_path, spawn_directory, created_not_before_ms) else {
        return Ok(CaptureAttempt::NotFound);
    };
    let attempt = match crate::db::set_cli_session_id_if_missing(node_id, &id) {
        Ok(true) => Ok(CaptureAttempt::Stored(id)),
        Ok(false) => Ok(CaptureAttempt::AlreadyStored),
        Err(error) => Err(error.to_string()),
    };
    if matches!(attempt, Ok(CaptureAttempt::Stored(_))) {
        crate::agent::process::PROCESS_REGISTRY.mark_cli_session_id_known(node_id);
    }
    attempt
}

/// Background poller (issue #1774): read Cline's local SQLite until a
/// session created in this spawn's time window appears, then write
/// `cli_session_id` via the "fill-only" predicate so a later capture
/// (e.g. one driven by the `~/.cline/data/sessions/<id>/` fallback in a
/// future patch) cannot clobber it. Cancels if the node is no longer in
/// the process registry (killed / crashed before the TUI flushed).
///
/// The primary capture path is this poller — Cline 3.x has no attention
/// hook surface that surfaces the session id (issue #1770 research is
/// still pending a follow-up), so the SQLite read is the only route
/// until a hook lands.
pub fn start_capture_poller(node_id: i64, spawn_directory: String, env_type: EnvType) {
    let spawn_epoch_ms = chrono::Utc::now().timestamp_millis();
    tauri::async_runtime::spawn(async move {
        let not_before = spawn_epoch_ms.saturating_sub(CAPTURE_SKEW_MS);
        // Use the host-path resolver (Round 1 review): a Windows
        // Buildmesh driving a WSL Cline must open the guest store via
        // a `\\wsl$\…` UNC path; the raw POSIX path would silently
        // fail to find the file on the host.
        let Some(db_path) = crate::env::cline_db_path_for_host(env_type, &spawn_directory) else {
            tracing::warn!("cline session capture: no db path for env {env_type:?}");
            return;
        };
        for (attempt, delay) in RETRY_DELAYS_MS
            .iter()
            .copied()
            .chain(std::iter::repeat_n(
                EXTENDED_POLL_DELAY_MS,
                EXTENDED_POLL_COUNT,
            ))
            .enumerate()
        {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if !crate::agent::process::PROCESS_REGISTRY.contains(&node_id) {
                tracing::debug!("cline session capture: node {node_id} gone, stop");
                return;
            }
            let path = db_path.clone();
            let dir = spawn_directory.clone();
            // Read the provider DB and conditionally persist the captured ID
            // in one blocking task. A separate DB hop after every scan adds
            // needless pool churn and leaves a race between the two steps.
            let captured = crate::blocking::run_blocking("cline_capture", move || {
                capture_attempt(node_id, &path, &dir, not_before)
            })
            .await;
            let capture = match captured {
                Ok(attempt) => attempt,
                Err(error) => {
                    tracing::warn!(
                        "cline session capture: blocking task failed for node {node_id}: {error}"
                    );
                    return;
                }
            };
            let id = match capture {
                CaptureAttempt::AlreadyStored => return,
                CaptureAttempt::NotFound => continue,
                CaptureAttempt::Stored(id) => id,
            };
            if !crate::agent::process::PROCESS_REGISTRY.contains(&node_id) {
                return;
            }
            tracing::info!(
                "cline session capture: stored {id} for node {node_id} (attempt {})",
                attempt + 1
            );
            return;
        }
        if !crate::services::session_recovery::identity_already_stored(node_id).await {
            tracing::warn!(
                "cline session capture: gave up for node {node_id} in {spawn_directory}"
            );
        }
    });
}

#[cfg(test)]
#[path = "cline_session_capture_tests.rs"]
mod capture_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn sess(id: &str, dir: &str, created: i64, interactive: bool) -> ListedSession {
        ListedSession {
            session_id: id.into(),
            cwd: dir.into(),
            created_ms: created,
            interactive,
        }
    }

    // ── is_cline_session_id (issue #1769 observed shape) ──────────────

    #[test]
    fn accepts_canonical_epochms_suffix_form() {
        assert!(is_cline_session_id("1789757012702_7of3e"));
        assert!(is_cline_session_id("1789757012702_00000"));
        assert!(is_cline_session_id("1700000000000_abcde"));
    }

    #[test]
    fn rejects_non_cline_shapes() {
        // UUID (Anthropic / Codex) — different prefix, no underscore.
        assert!(!is_cline_session_id("550e8400e29b41d4a716446655440000"));
        // OpenCode `ses_…` form.
        assert!(!is_cline_session_id("ses_fc52ccfb9ffek1jl23ZwpRuSP7"));
        // CommandCode `sess_…` form.
        assert!(!is_cline_session_id("sess_abc123"));
        // Wrong suffix length (Round 1 review: validator accepts
        // 5-char legacy and 6-char current; 4 or 7 must reject).
        assert!(!is_cline_session_id("1789757012702_abc"));
        assert!(!is_cline_session_id("1789757012702_abcdefg"));
        // Upper-case suffix not allowed (issue #1769 sample is lowercase).
        assert!(!is_cline_session_id("1789757012702_ABCDE"));
        // Non-digit epoch.
        assert!(!is_cline_session_id("17a9757012702_7of3e"));
        // Empty / partial.
        assert!(!is_cline_session_id(""));
        assert!(!is_cline_session_id("_7of3e"));
        assert!(!is_cline_session_id("1789757012702_"));
        // Legacy 10-digit epoch (must be ≥13 per issue #1769 minimum).
        assert!(!is_cline_session_id("1570123456_abcde"));
    }

    #[test]
    fn accepts_session_prefixed_current_shape() {
        // Round 1 review: real Cline 3.0.x mints `session_<epoch>_<5 or 6 base36>`
        // ids; the validator must accept that and reject the subagent
        // continuation.
        assert!(is_cline_session_id("session_1789901791099_yrvad"));
        assert_eq!(
            session_id_epoch_ms("session_1789901791099_yrvad"),
            Some(1_789_901_791_099)
        );
        // Legacy form still passes.
        assert_eq!(
            session_id_epoch_ms("1789757012702_7of3e"),
            Some(1_789_757_012_702)
        );
    }

    #[test]
    fn rejects_subagent_continuation() {
        // A Cline subagent row carries the parent root's id followed by
        // `__agent_<subagent_epoch>_<subagent_suffix>`. `--id <subagent>`
        // does not resume the conversation the user opened, so the
        // validator must reject these.
        assert!(!is_cline_session_id(
            "session_1789767699203_rfzyx__agent_1789771309502_ctlfb6"
        ));
        assert!(!is_cline_session_id(
            "1789757012702_7of3e__agent_1234567890_aaaaa"
        ));
        // The epoch extractor must also refuse them so the freshness
        // gate cannot accidentally bind a subagent.
        assert!(
            session_id_epoch_ms("session_1789767699203_rfzyx__agent_1789771309502_ctlfb6")
                .is_none()
        );
    }

    #[test]
    fn session_id_epoch_ms_rejects_non_conforming_shapes() {
        // Round 2 review: the docstring on `session_id_epoch_ms` claims
        // it returns `None` for any id that does not pass
        // `is_cline_session_id`. The original implementation only ran
        // the structural shape check, so a syntactically well-formed
        // but semantically invalid id (e.g. wrong suffix length or
        // characters) parsed a phantom epoch. The fix is to gate on
        // the validator; the test pins the predicate.
        assert!(
            session_id_epoch_ms("12345_invalid").is_none(),
            "wrong suffix length must not leak a phantom epoch"
        );
        assert!(
            session_id_epoch_ms("12345_INVALID").is_none(),
            "upper-case suffix must not leak a phantom epoch"
        );
        assert!(
            session_id_epoch_ms("12345_").is_none(),
            "empty suffix must not leak a phantom epoch"
        );
        assert!(
            session_id_epoch_ms("").is_none(),
            "empty input must not leak a phantom epoch"
        );
        assert!(
            session_id_epoch_ms("_7of3e").is_none(),
            "no epoch prefix must not leak a phantom epoch"
        );
        // But a valid Cline id still parses its leading epoch.
        assert_eq!(
            session_id_epoch_ms("1789757012702_7of3e"),
            Some(1_789_757_012_702)
        );
        assert_eq!(
            session_id_epoch_ms("session_1789901791099_yrvad"),
            Some(1_789_901_791_099)
        );
    }

    // ── select_id_for_directory ────────────────────────────────────────

    #[test]
    fn select_matches_windows_directory_slash_and_case() {
        let sessions = vec![sess(
            "1789757012702_7of3e",
            r"F:\src\buildmesh\.claude\worktrees\high-crisp-buttercup",
            100,
            true,
        )];
        let id = select_id_for_directory(
            &sessions,
            r"f:/src/buildmesh/.claude/worktrees/high-crisp-buttercup",
            50,
        );
        assert_eq!(id, Some("1789757012702_7of3e"));
    }

    #[test]
    fn select_matches_unc_wsl_path() {
        let sessions = vec![sess(
            "1789757012702_unc01",
            r"\\wsl$\Ubuntu\home\adam\src",
            100,
            true,
        )];
        assert_eq!(
            select_id_for_directory(&sessions, "//wsl$/Ubuntu/home/adam/src", 50),
            Some("1789757012702_unc01")
        );
    }

    #[test]
    fn select_matches_wsl_mnt_drive_case() {
        let sessions = vec![sess(
            "1789757012702_mnt01",
            "/mnt/f/src/buildmesh",
            100,
            true,
        )];
        assert_eq!(
            select_id_for_directory(&sessions, "/mnt/F/src/buildmesh", 50),
            Some("1789757012702_mnt01")
        );
    }

    #[test]
    fn select_rejects_one_shot_runs() {
        // Cline without `-i` and a positional prompt is one-shot and exits;
        // its row has `interactive = 0` and must never bind a node.
        // Round 3 review: the previous fixture used `1789757012702_one_sh`,
        // whose suffix contains `_`, so `is_cline_session_id` already
        // rejected it before the interactive filter ran — the test
        // could not detect a regression that dropped the `interactive`
        // predicate. The new fixture uses a valid Cline id suffix
        // (`..._onesh`) so the validator passes and the interactive
        // filter is the only thing keeping `onesh` out of the result.
        let sessions = vec![
            sess("1789757012702_inter", "/repo", 100, true),
            sess("1789757012702_onesh", "/repo", 101, false),
        ];
        assert_eq!(
            select_id_for_directory(&sessions, "/repo", 50),
            Some("1789757012702_inter")
        );
    }

    #[test]
    fn select_rejects_malformed_ids() {
        let sessions = vec![
            sess("not-a-cline-id", "/repo", 100, true),
            sess("ses_abc", "/repo", 100, true),
            sess("550e8400e29b41d4a716446655440000", "/repo", 100, true),
        ];
        assert!(select_id_for_directory(&sessions, "/repo", 50).is_none());
    }

    #[test]
    fn select_refuses_to_bind_two_viable_fresh_candidates() {
        // Round 3 review: two fresh spawns in the same cwd inside the
        // 2 s skew window both see the same SQLite row. The AGY fresh
        // path (hook as primary) and the Cline historic path
        // (`select_recovery_identity`) both refuse to bind under
        // ambiguity; the fresh path now matches that policy.
        let sessions = vec![
            sess("1789757012702_old00", "/repo", 100, true),
            sess("1789757012702_newer", "/repo", 200, true),
            sess("1789757012702_newst", "/repo", 300, true),
        ];
        // Three viable rows → refuse to guess.
        assert!(
            select_id_for_directory(&sessions, "/repo", 50).is_none(),
            "multiple viable fresh candidates must not bind a node"
        );
    }

    #[test]
    fn select_binds_single_viable_fresh_candidate() {
        // Suffix must be 5 base36 chars to pass `is_cline_session_id`.
        let sessions = vec![sess("1789757012702_solo0", "/repo", 100, true)];
        assert_eq!(
            select_id_for_directory(&sessions, "/repo", 50),
            Some("1789757012702_solo0")
        );
    }

    #[test]
    fn select_refuses_when_two_viable_share_one_directory() {
        // Two rows anchored to the same `cwd` — picking the newest
        // would cross-wire the two spawns' `cli_session_id`.
        let sessions = vec![
            sess("1789757012702_aaaaa", "/repo", 100, true),
            sess("1789757012702_bbbbb", "/repo", 200, true),
        ];
        assert!(
            select_id_for_directory(&sessions, "/repo", 50).is_none(),
            "two same-directory viable candidates must not bind"
        );
    }

    #[test]
    fn select_rejects_rows_outside_time_window() {
        // Row 150 is fresh enough but its created_ms < not_before. Without
        // this gate, a user opening the same directory twice would bind the
        // older session and resume it incorrectly.
        let sessions = vec![sess("1789757012702_oldie", "/repo", 150, true)];
        assert!(select_id_for_directory(&sessions, "/repo", 500).is_none());
    }

    #[test]
    fn select_returns_none_for_no_directory_match() {
        let sessions = vec![sess("1789757012702_match", "/other", 100, true)];
        assert!(select_id_for_directory(&sessions, "/repo", 50).is_none());
    }

    // ── list_recent_interactive_sessions (SQLite read) ────────────────

    fn open_test_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        // Round 1 review: the real Cline 3.0.x `sessions` table uses
        // `started_at TEXT` (ISO 8601) for wall-clock creation time, and
        // the freshness gate operates on the epoch ms embedded in
        // `session_id` — not on a column the SQLite read touches. This
        // schema mirrors the production shape just enough for the read
        // path to compile and the predicate (`interactive = 1`,
        // `session_id NOT LIKE '%__agent_%'`) to fire.
        conn.execute(
            "CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                pid INTEGER NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                status TEXT NOT NULL,
                interactive INTEGER NOT NULL,
                cwd TEXT NOT NULL,
                updated_at TEXT NOT NULL
             )",
            [],
        )
        .unwrap();
        conn
    }

    fn insert_session(
        conn: &Connection,
        id: &str,
        cwd: &str,
        interactive: bool,
        _started_at_ms: i64,
    ) {
        // ISO 8601 string derived from the embedded epoch ms so the
        // row's wall-clock and the session_id epoch agree. The
        // freshness gate operates on the embedded epoch, and the SQL
        // time predicate operates on this column — they must agree
        // for the historic recovery window filter to behave like the
        // production schema.
        let started_at = session_id_epoch_ms(id)
            .and_then(ms_to_iso8601)
            .unwrap_or_else(|| "2026-09-18T18:00:00.000Z".to_string());
        conn.execute(
            "INSERT INTO sessions (session_id, source, pid, started_at, status, interactive, cwd, updated_at) \
             VALUES (?1, 'cli', 1, ?4, 'idle', ?2, ?3, ?4)",
            params![id, i64::from(interactive), cwd, started_at],
        )
        .unwrap();
    }

    #[test]
    fn list_recent_filters_out_non_interactive_sessions() {
        let conn = open_test_db();
        insert_session(&conn, "1789757012702_aaaaa", "/repo", true, 100);
        insert_session(&conn, "1789757012702_bbbbb", "/repo", false, 110);
        insert_session(&conn, "1789757012702_ccccc", "/other", true, 120);
        let sessions = list_recent_interactive_sessions(&conn, 0).unwrap();
        assert_eq!(sessions.len(), 2);
        assert!(sessions.iter().all(|s| s.interactive));
        let ids: Vec<&str> = sessions.iter().map(|s| s.session_id.as_str()).collect();
        assert!(ids.contains(&"1789757012702_aaaaa"));
        assert!(ids.contains(&"1789757012702_ccccc"));
        assert!(!ids.contains(&"1789757012702_bbbbb"));
    }

    #[test]
    fn list_recent_orders_newest_first() {
        let conn = open_test_db();
        insert_session(&conn, "1789757012702_older", "/repo", true, 100);
        insert_session(&conn, "1789757012702_newer", "/repo", true, 200);
        let sessions = list_recent_interactive_sessions(&conn, 0).unwrap();
        assert_eq!(sessions.first().unwrap().session_id, "1789757012702_newer");
        assert_eq!(sessions.last().unwrap().session_id, "1789757012702_older");
    }

    #[test]
    fn list_recent_honours_not_before_floor() {
        let conn = open_test_db();
        // Round 1 review: the freshness gate operates on the epoch ms
        // embedded in `session_id`, not on a `time_created` column. Pick
        // two distinct epoch ms (a 13-digit prefix the validator
        // accepts) and a not-before floor that sits between them so the
        // older row is filtered out.
        insert_session(&conn, "session_1789757012700_older", "/repo", true, 0);
        insert_session(&conn, "session_1789757012702_newer", "/repo", true, 0);
        let sessions = list_recent_interactive_sessions(&conn, 1_789_757_012_701).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, "session_1789757012702_newer");
    }

    #[test]
    fn list_recent_excludes_subagent_rows() {
        let conn = open_test_db();
        insert_session(
            &conn,
            "session_1789767699203_rfzyx",
            "/repo",
            true,
            1_789_767_699_203,
        );
        insert_session(
            &conn,
            "session_1789767699203_rfzyx__agent_1789771309502_ctlfb6",
            "/repo",
            true,
            1_789_771_309_502,
        );
        let sessions = list_recent_interactive_sessions(&conn, 0).unwrap();
        // The SQL `NOT LIKE '%__agent_%'` filter plus the validator's
        // epoch extractor (which rejects subagent ids) must drop the
        // subagent row; only the parent root survives.
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, "session_1789767699203_rfzyx");
        assert_eq!(sessions[0].created_ms, 1_789_767_699_203);
    }

    // ── find_historic_id_for_db_path ──────────────────────────────────

    fn write_test_db(dir: &Path, rows: &[(String, String, i64, bool)]) -> std::path::PathBuf {
        let db_path = dir.join("sessions.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                pid INTEGER NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                status TEXT NOT NULL,
                interactive INTEGER NOT NULL,
                cwd TEXT NOT NULL,
                updated_at TEXT NOT NULL
             )",
            [],
        )
        .unwrap();
        for (id, cwd, _created_ms, interactive) in rows {
            // Set started_at from the embedded epoch ms in session_id,
            // so the row's wall-clock and the session_id epoch agree.
            // The fourth tuple element (`_created_ms`) is no longer
            // needed but kept for backward compatibility with the
            // existing tests.
            let started_at = session_id_epoch_ms(id)
                .and_then(ms_to_iso8601)
                .unwrap_or_else(|| "2026-09-18T18:00:00.000Z".to_string());
            conn.execute(
                "INSERT INTO sessions (session_id, source, pid, started_at, status, interactive, cwd, updated_at) \
                 VALUES (?1, 'cli', 1, ?4, 'idle', ?2, ?3, ?4)",
                params![id, i64::from(*interactive), cwd, started_at],
            )
            .unwrap();
        }
        db_path
    }

    #[test]
    fn historic_recovery_picks_newest_in_window_for_directory() {
        let temp = crate::env::test_helpers::TestDir::new("cline_session_historic");
        // Round 1 review: the freshness gate operates on the epoch ms
        // embedded in `session_id`. Anchor 1_789_757_012_800 → window
        // [1_789_757_010_800, 1_789_757_312_800]. The oldie row sits
        // *before* the lower bound (anchor − CLOCK_SKEW_MS); the match
        // row sits inside the window.
        let rows = vec![
            (
                "session_1789757010700_oldie".into(),
                "/repo".into(),
                0,
                true,
            ),
            (
                "session_1789757012750_match".into(),
                "/repo".into(),
                0,
                true,
            ),
            (
                "session_1789757012760_onesh".into(),
                "/repo".into(),
                0,
                false,
            ),
            (
                "ses_fc52ccfb9ffek1jl23ZwpRuSP7".into(),
                "/repo".into(),
                0,
                true,
            ),
        ];
        let db_path = write_test_db(temp.path(), &rows);
        let id = find_historic_id_for_db_path(&db_path, "/repo", 1_789_757_012_800, true)
            .expect("historic recovery must pick the only matching interactive row");
        assert_eq!(id, "session_1789757012750_match");
    }

    #[test]
    fn historic_recovery_skips_one_shot_and_malformed_rows() {
        let temp = crate::env::test_helpers::TestDir::new("cline_session_filter");
        // No recorded start: window is unbounded above, bounded below by
        // anchor − CLOCK_SKEW_MS (2_000). Anchor 1_789_757_012_802 —
        // cutoff = 1_789_757_010_802; the 700-epoch row sits inside the
        // window, the 760-epoch row sits outside (and is non-interactive
        // anyway).
        let rows = vec![
            (
                "session_1789757012700_match".into(),
                "/repo".into(),
                0,
                true,
            ),
            (
                "session_1789757012760_onesh".into(),
                "/repo".into(),
                0,
                false,
            ),
            (
                "ses_fc52ccfb9ffek1jl23ZwpRuSP7".into(),
                "/repo".into(),
                0,
                true,
            ),
        ];
        let db_path = write_test_db(temp.path(), &rows);
        let id = find_historic_id_for_db_path(&db_path, "/repo", 1_789_757_012_802, false)
            .expect("must still pick the 700-epoch interactive row");
        assert_eq!(id, "session_1789757012700_match");
    }

    #[test]
    fn historic_recovery_returns_none_for_missing_db() {
        let temp = crate::env::test_helpers::TestDir::new("cline_session_missing");
        let db_path = temp.path().join("does_not_exist.db");
        assert!(find_historic_id_for_db_path(&db_path, "/repo", 1_789_757_012_500, true).is_none());
    }

    #[test]
    fn historic_recovery_returns_none_for_no_directory_match() {
        let temp = crate::env::test_helpers::TestDir::new("cline_session_other");
        let rows = vec![(
            "session_1789757012700_match".into(),
            "/repo".into(),
            0,
            true,
        )];
        let db_path = write_test_db(temp.path(), &rows);
        assert!(
            find_historic_id_for_db_path(&db_path, "/elsewhere", 1_789_757_012_500, true).is_none()
        );
    }

    /// Round 3 review: the opencode sibling hit a real bug where a
    /// global `LIMIT 50` over every project's rows hid the wanted
    /// row (issue #1294 follow-up). Mirror the regression test for
    /// Cline — fill the store with 600 older rows from a different
    /// directory, then assert that the wanted row is still
    /// recoverable because the SQL time predicate filters before
    /// the LIMIT applies.
    #[test]
    fn historic_recovers_wanted_row_even_when_global_limit_is_smaller() {
        let temp = crate::env::test_helpers::TestDir::new("cline_session_overflow");
        let db_path = temp.path().join("sessions.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                pid INTEGER NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                status TEXT NOT NULL,
                interactive INTEGER NOT NULL,
                cwd TEXT NOT NULL,
                updated_at TEXT NOT NULL
             )",
        )
        .unwrap();
        let mut stmt = conn
            .prepare(
                "INSERT INTO sessions (session_id, source, pid, started_at, status, interactive, cwd, updated_at) \
                 VALUES (?1, 'cli', 1, ?2, 'idle', 1, '/other', ?2)",
            )
            .unwrap();
        for i in 0..600 {
            let id = format!("session_1789756000000_o{i:04}_aaa");
            let started_at = ms_to_iso8601(1_789_756_000_000 + i).unwrap();
            stmt.execute(rusqlite::params![id, started_at]).unwrap();
        }
        drop(stmt);
        conn.execute(
            "INSERT INTO sessions (session_id, source, pid, started_at, status, interactive, cwd, updated_at) \
             VALUES ('session_1789757012750_wantd', 'cli', 1, '2026-09-18T18:43:32.750Z', 'idle', 1, '/repo', '2026-09-18T18:43:32.750Z')",
            [],
        )
        .unwrap();
        let id = find_historic_id_for_db_path(
            &db_path,
            "/repo",
            1_789_757_012_800,
            true,
        )
        .expect("historic recovery must find the wanted row even when 600 older rows from a different cwd fill the table");
        assert_eq!(id, "session_1789757012750_wantd");
    }

    /// Round 4 review: the SQL `LIMIT 500` was leaking onto the
    /// open-ended legacy path (`recorded_start=false` →
    /// `not_after = i64::MAX` → sentinel `9999-12-31T23:59:59.999Z`).
    /// 600 newer interactive rows in another cwd would hide the wanted
    /// row because `ORDER BY rowid DESC` would scroll past it. We now
    /// drop the LIMIT when the upper bound is the sentinel.
    ///
    /// Round 5 review: this test now inserts the wanted row FIRST and
    /// the 600 crowding rows AFTER it, so the wanted row holds the
    /// lowest rowid. With `ORDER BY rowid DESC LIMIT 500` the wanted
    /// row is below the cut and `LIMIT 500` would have hidden it;
    /// without `LIMIT` (the open-ended fix) all 601 rows fit in the
    /// result set and the wanted row is reachable. A mutation that
    /// forces `open_ended = false` makes the test return `None`.
    #[test]
    fn historic_recovers_wanted_row_on_open_ended_upper_bound() {
        let temp = crate::env::test_helpers::TestDir::new("cline_session_open_ended");
        let db_path = temp.path().join("sessions.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                pid INTEGER NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                status TEXT NOT NULL,
                interactive INTEGER NOT NULL,
                cwd TEXT NOT NULL,
                updated_at TEXT NOT NULL
             )",
        )
        .unwrap();
        // Wanted row FIRST so it holds the lowest rowid. With
        // `ORDER BY rowid DESC LIMIT 500` the 600 crowd (inserted
        // after) would scroll past it and hide the wanted row; the
        // open-ended fix (no LIMIT) keeps the wanted row reachable.
        conn.execute(
            "INSERT INTO sessions (session_id, source, pid, started_at, status, interactive, cwd, updated_at) \
             VALUES ('session_1789757012750_wantd', 'cli', 1, '2026-09-18T18:43:32.750Z', 'idle', 1, '/repo', '2026-09-18T18:43:32.750Z')",
            [],
        )
        .unwrap();
        let mut stmt = conn
            .prepare(
                "INSERT INTO sessions (session_id, source, pid, started_at, status, interactive, cwd, updated_at) \
                 VALUES (?1, 'cli', 1, ?2, 'idle', 1, '/other', ?2)",
            )
            .unwrap();
        // 600 NEWER rows in /other (after the wanted row's epoch and
        // with higher rowids).
        for i in 0..600 {
            let id = format!("session_1789757013000_n{i:04}_bbb");
            let started_at = ms_to_iso8601(1_789_757_013_000 + i).unwrap();
            stmt.execute(rusqlite::params![id, started_at]).unwrap();
        }
        // Open-ended upper bound (legacy path: recorded_start=false).
        let id = find_historic_id_for_db_path(
            &db_path,
            "/repo",
            1_789_757_012_800,
            false,
        )
        .expect("historic recovery must find the wanted row even when 600 newer rows from another cwd sit above it in rowid order; the open-ended upper bound has no LIMIT");
        assert_eq!(id, "session_1789757012750_wantd");
    }

    #[test]
    fn historic_recovery_refuses_when_two_candidates_share_the_window() {
        // Two valid interactive rows in the same directory inside the
        // spawn window — `select_recovery_identity` must refuse to guess.
        // This is the deliberate fail-safe that prevents resuming the
        // wrong conversation when the user opened the same dir twice
        // (issue #1774 acceptance: no cross-binding).
        let temp = crate::env::test_helpers::TestDir::new("cline_session_ambiguous");
        let rows = vec![
            (
                "session_1789757012750_a0001".into(),
                "/repo".into(),
                0,
                true,
            ),
            (
                "session_1789757012751_a0002".into(),
                "/repo".into(),
                0,
                true,
            ),
        ];
        let db_path = write_test_db(temp.path(), &rows);
        assert!(
            find_historic_id_for_db_path(&db_path, "/repo", 1_789_757_012_800, true).is_none(),
            "two viable candidates in the spawn window must not bind a node"
        );
    }
}
