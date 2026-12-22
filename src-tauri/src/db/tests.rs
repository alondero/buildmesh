//! Integration tests for the schema-evolution runner (`db::migrations`).
//!
//! These tests exercise the ACTUAL [`migrations::evolve_to`] function from
//! `db::migrations` against in-memory connections with various pre-current
//! schemas to verify the runner handles v6+ upgrades correctly. The
//! pre-#249 tests that simulated v2 → current upgrades were removed
//! with the v6 `migrate_projects_*` dead code; the new
//! `evolve_to_handles_v6_to_current` test pins the post-v6 migration
//! path the issue body specifically asks for.
//!
//! Run with: cargo test --package buildmesh --lib db::tests

use std::collections::HashSet;
use std::sync::atomic::Ordering;

fn suspended_recovery_schema() -> rusqlite::Connection {
    let conn = pending_removal_schema();
    conn.execute_batch(
        "ALTER TABLE agent_nodes ADD COLUMN use_worktree INTEGER DEFAULT 1;
        ALTER TABLE agent_nodes ADD COLUMN is_pinned INTEGER DEFAULT 0;
        ALTER TABLE agent_nodes ADD COLUMN position INTEGER DEFAULT 0;
        ALTER TABLE agent_nodes ADD COLUMN source_pr INTEGER;
        ALTER TABLE agent_nodes ADD COLUMN head_repo_owner TEXT;
        ALTER TABLE agent_nodes ADD COLUMN head_repo_clone_url TEXT;
        ALTER TABLE agent_nodes ADD COLUMN source_pr_pinned_sha TEXT;
        ALTER TABLE agent_nodes ADD COLUMN signal_health TEXT DEFAULT 'healthy';
        ALTER TABLE agent_nodes ADD COLUMN worktree_path TEXT;
        ALTER TABLE agent_nodes ADD COLUMN spawn_configuration TEXT;
        ALTER TABLE agent_nodes ADD COLUMN lifecycle_snapshot TEXT;
        ALTER TABLE agent_nodes ADD COLUMN project_scope TEXT;
        ALTER TABLE agent_nodes ADD COLUMN status_changed_at TEXT;
        ALTER TABLE agent_nodes ADD COLUMN session_started_at INTEGER;
        CREATE TABLE legacy_autopilot_retirements(node_id INTEGER PRIMARY KEY);
        UPDATE agent_nodes SET status = 'suspended';
        INSERT INTO agent_nodes (id, mesh_id, name, path, status, cli_session_id)
        VALUES (43, 1, 'empty', '/repo', 'suspended', ''),
               (44, 1, 'known', '/repo', 'suspended', 'known'),
               (45, 1, 'archived', '/repo', 'archived', NULL);",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO app_settings VALUES ('codex_legacy_session_backfill_v1', '1')",
        [],
    )
    .unwrap();
    conn
}

#[test]
fn startup_resume_lists_missing_and_empty_identities_after_legacy_migration() {
    let conn = suspended_recovery_schema();
    let mut ids = super::list_suspended_nodes_inner(&conn)
        .unwrap()
        .into_iter()
        .map(|node| node.id)
        .collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, vec![42, 43, 44]);
}

#[test]
fn recovery_does_not_overwrite_or_share_an_identity_or_revive_a_changed_node() {
    let conn = suspended_recovery_schema();
    let nodes = super::list_suspended_nodes_inner(&conn).unwrap();
    let node = nodes.iter().find(|node| node.id == 42).unwrap();
    let sibling = nodes.iter().find(|node| node.id == 43).unwrap();
    assert!(!super::recover_suspended_cli_session_id_inner(&conn, node, "known", None).unwrap());
    conn.execute(
        "UPDATE agent_nodes SET status = 'running' WHERE id = 42",
        [],
    )
    .unwrap();
    assert!(
        !super::recover_suspended_cli_session_id_inner(&conn, node, "recovered", None).unwrap()
    );
    conn.execute(
        "UPDATE agent_nodes SET status = 'suspended', provider = 'agy' WHERE id = 42",
        [],
    )
    .unwrap();
    assert!(
        !super::recover_suspended_cli_session_id_inner(&conn, node, "recovered", None).unwrap()
    );
    assert!(
        super::recover_suspended_cli_session_id_inner(&conn, sibling, "recovered", None).unwrap()
    );
    assert!(
        !super::recover_suspended_cli_session_id_inner(&conn, sibling, "replacement", None)
            .unwrap()
    );
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = NULL WHERE id = 43",
        [],
    )
    .unwrap();
    conn.execute(
        "UPDATE agent_nodes SET session_started_at = 1234 WHERE id = 43",
        [],
    )
    .unwrap();
    assert!(
        !super::recover_suspended_cli_session_id_inner(&conn, sibling, "old-generation", None)
            .unwrap()
    );
    assert!(super::recover_suspended_cli_session_id_inner(
        &conn,
        sibling,
        "new-generation",
        Some(1234)
    )
    .unwrap());
}

#[test]
fn session_started_at_ms_reads_null_valid_and_missing_rows() {
    let conn = suspended_recovery_schema();
    assert_eq!(
        super::agent_node::session_started_at_ms_inner(&conn, 42).unwrap(),
        None
    );
    conn.execute(
        "UPDATE agent_nodes SET session_started_at = 1234 WHERE id = 43",
        [],
    )
    .unwrap();
    assert_eq!(
        super::agent_node::session_started_at_ms_inner(&conn, 43).unwrap(),
        Some(1234)
    );
    assert_eq!(
        super::agent_node::session_started_at_ms_inner(&conn, 999_999).unwrap(),
        None
    );
}

#[test]
fn live_identity_recovery_rejects_regeneration_relocation_and_duplicate_claims() {
    let conn = suspended_recovery_schema();
    let nodes = super::list_suspended_nodes_inner(&conn).unwrap();
    let node = nodes.iter().find(|node| node.id == 43).unwrap();
    conn.execute(
        "UPDATE agent_nodes SET status = 'awaiting_input', session_started_at = 100 WHERE id = 43",
        [],
    )
    .unwrap();
    assert!(!super::recover_live_cli_session_id_inner(&conn, node, "known", Some(100)).unwrap());
    assert!(!super::recover_live_cli_session_id_inner(&conn, node, "late", Some(99)).unwrap());
    conn.execute("UPDATE agent_nodes SET use_worktree = 0 WHERE id = 43", [])
        .unwrap();
    assert!(!super::recover_live_cli_session_id_inner(&conn, node, "late", Some(100)).unwrap());
    conn.execute(
        "UPDATE agent_nodes SET use_worktree = 1, status = 'suspended' WHERE id = 43",
        [],
    )
    .unwrap();
    assert!(!super::recover_live_cli_session_id_inner(&conn, node, "late", Some(100)).unwrap());
    conn.execute(
        "UPDATE agent_nodes SET status = 'completed' WHERE id = 43",
        [],
    )
    .unwrap();
    assert!(super::recover_live_cli_session_id_inner(&conn, node, "late", Some(100)).unwrap());
    assert!(
        !super::recover_live_cli_session_id_inner(&conn, node, "replacement", Some(100)).unwrap()
    );
    let stored: String = conn
        .query_row(
            "SELECT cli_session_id FROM agent_nodes WHERE id = 43",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored, "late");
}

#[test]
fn attention_capture_cannot_claim_another_nodes_session() {
    let conn = suspended_recovery_schema();
    assert!(!super::agent_node::set_cli_session_id_if_missing_inner(&conn, 43, "known").unwrap());
    let stored: String = conn
        .query_row(
            "SELECT cli_session_id FROM agent_nodes WHERE id=43",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored, "");
    assert!(
        super::agent_node::set_cli_session_id_if_missing_inner(&conn, 43, "own-session").unwrap()
    );
}

#[test]
fn attention_capture_can_reuse_an_identity_owned_only_by_archived_node() {
    let conn = suspended_recovery_schema();
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = 'archived-session' WHERE id = 45",
        [],
    )
    .unwrap();
    assert!(
        super::agent_node::set_cli_session_id_if_missing_inner(&conn, 43, "archived-session")
            .unwrap()
    );
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = NULL, status = 'running', session_started_at = 200 WHERE id = 43",
        [],
    ).unwrap();
    let live = super::agent_node::get_agent_node_by_id_inner(&conn, 43).unwrap();
    assert!(
        super::recover_live_cli_session_id_inner(&conn, &live, "archived-session", Some(200))
            .unwrap()
    );
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = NULL WHERE id = 43",
        [],
    )
    .unwrap();
    let suspended = super::agent_node::get_agent_node_by_id_inner(&conn, 42).unwrap();
    assert!(super::recover_suspended_cli_session_id_inner(
        &conn,
        &suspended,
        "archived-session",
        None
    )
    .unwrap());
    let owner_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM agent_nodes WHERE cli_session_id = 'archived-session' AND status != 'archived'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(owner_count, 1);
}

#[test]
fn v39_migrates_legacy_session_generation_keys_into_agent_nodes() {
    let conn = suspended_recovery_schema();
    conn.execute(
        "INSERT INTO app_settings VALUES ('session_started_at:43', '1234')",
        [],
    )
    .unwrap();
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

    let started: Option<i64> = conn
        .query_row(
            "SELECT session_started_at FROM agent_nodes WHERE id = 43",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(started, Some(1234));
    let old_key_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM app_settings WHERE key = 'session_started_at:43'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old_key_count, 0);
}

#[test]
fn hook_session_capture_only_fills_a_missing_cli_session_id() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE agent_nodes (
            id INTEGER PRIMARY KEY,
            cli_session_id TEXT,
            status TEXT NOT NULL DEFAULT 'running'
         );
         INSERT INTO agent_nodes (id, cli_session_id) VALUES
            (1, NULL),
            (2, ''),
            (3, 'already-captured');",
    )
    .unwrap();

    assert!(super::set_cli_session_id_if_missing_inner(&conn, 1, "hook-one").unwrap());
    assert!(super::set_cli_session_id_if_missing_inner(&conn, 2, "hook-two").unwrap());
    assert!(!super::set_cli_session_id_if_missing_inner(&conn, 3, "stale-hook").unwrap());
    assert!(!super::set_cli_session_id_if_missing_inner(&conn, 999, "missing-node").unwrap());

    let ids: Vec<Option<String>> = (1..=3)
        .map(|id| {
            conn.query_row(
                "SELECT cli_session_id FROM agent_nodes WHERE id = ?1",
                rusqlite::params![id],
                |row| row.get(0),
            )
            .unwrap()
        })
        .collect();
    assert_eq!(
        ids,
        vec![
            Some("hook-one".to_string()),
            Some("hook-two".to_string()),
            Some("already-captured".to_string()),
        ]
    );
}

// Issue #1294 — two Root Nodes in the same mesh root share an OpenCode
// `directory`; the SQLite poller would conflate them (it matches on
// `directory` + `time_created`), but the OpenCode plugin POSTs each
// TUI's `session.created` event to a per-node URL
// (`/api/attention/<node_id>`, where `node_id` comes from
// `BUILDMESH_SESSION_ID` set per-agent by `spawn_environment`). The DB
// write is therefore per-row, not per-directory — the fill-only
// `UPDATE … WHERE id = ?2` clause in `set_cli_session_id_if_missing_inner`
// pins the right row from the URL path component. A regression that
// swapped `id` for a directory-derived id would re-introduce the
// two-Root-Node collision; the existing
// `set_cli_session_id_if_missing_basic_semantics` test pins the row
// semantics, and the route's `path_without_query.strip_prefix(
// "/api/attention/")` parse is the only place that derives `node_id`
// from the wire. Testing the route end-to-end requires the live HTTP
// harness (out of scope for an inner-helper unit test).
//
// File-level `#[cfg(test)]` is applied by the parent module's
// `#[cfg(test)] mod tests;` declaration — no inner `mod tests {}` wrapper
// needed (clippy::module_inception otherwise fires because the file is
// already called `tests.rs`).

/// Regression: upgrading a v8 DB (post-rename, has `meshes` not `projects`)
/// to current must add the `source_issue` column to agent_nodes. Before
/// the fix, the migration was gated on the absence of the renamed-away
/// `projects` table and silently skipped, leaving the column missing
/// while still bumping schema_version → "no such column: source_issue"
/// at runtime. After #249 the runner's always-pass column walk
/// (`migrations::evolve_to`) is structurally responsible for the
/// same outcome — a v8 DB at the current version gains every column
/// the registry knows about regardless of the version-bump gate.
#[test]
fn test_v8_to_v9_adds_source_issue_via_safety_net() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO app_settings (key, value) VALUES ('schema_version', '9');
        CREATE TABLE IF NOT EXISTS meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS agent_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mesh_id INTEGER NOT NULL REFERENCES meshes(id),
            name TEXT NOT NULL,
            path TEXT NOT NULL,
            branch TEXT NOT NULL DEFAULT 'main',
            env TEXT NOT NULL DEFAULT 'windows',
            provider TEXT NOT NULL DEFAULT 'anthropic',
            status TEXT NOT NULL DEFAULT 'idle',
            cli_session_id TEXT,
            worktree_name TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        ",
    )
    .unwrap();

    // Precondition: schema_version is already at 9 (bug state), so the
    // version-gated pass in `evolve_to` sees no work to do. The
    // always-pass column walk must still add the missing column.
    let has_col_before: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'source_issue'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!has_col_before, "source_issue must be missing before fix");

    // Bug state: bump schema_version to current so the runner's
    // version-gated pass short-circuits (current >= 9). The
    // always-pass column walk is what should pick the column up.
    conn.execute(
        "UPDATE app_settings SET value = ?1 WHERE key = 'schema_version'",
        rusqlite::params![crate::db::migrations::SCHEMA_VERSION.to_string()],
    )
    .unwrap();

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

    let has_col_after: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'source_issue'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        has_col_after,
        "source_issue must exist after evolve_to's always-pass column walk"
    );

    // Idempotent: running evolve_to again must be a no-op (every ALTER
    // is gated on the pragma_table_info skip, every backfill on its
    // app_settings flag, every AlwaysStep is naturally idempotent).
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
}

/// Regression guard for the v18 sandbox column (issue #497): a pre-v18 `meshes`
/// table (no `sandbox` column) must gain it via the registry's always-pass
/// column walk, and a second call must be a no-op. Mirrors the source-issue
/// (v9) regression above — the same migration-gate-skipped bug class the
/// runner closes structurally.
#[test]
fn test_evolve_to_adds_v18_sandbox_column_idempotently() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
         );
         CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         INSERT INTO app_settings (key, value) VALUES ('schema_version', '17');",
    )
    .unwrap();

    let present = |c: &rusqlite::Connection| -> bool {
        c.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('meshes') WHERE name = 'sandbox'",
            [],
            |row| row.get(0),
        )
        .unwrap()
    };

    assert!(
        !present(&conn),
        "sandbox must be missing before evolve_to runs"
    );
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    assert!(
        present(&conn),
        "sandbox must exist after evolve_to's always-pass column walk"
    );
    // Idempotent: a second call must not error.
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    // Default must be 0 (off) — the feature is opt-in.
    conn.execute("INSERT INTO meshes (name, path) VALUES ('m', '/tmp/m')", [])
        .unwrap();
    let sandbox: i32 = conn
        .query_row("SELECT sandbox FROM meshes WHERE name = 'm'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(sandbox, 0, "sandbox must default to 0 (off)");
}

// --- Pending worktree removal queue ---

/// In-memory schema with just the tables the close path touches.
/// `delete_agent_node_enqueueing_removal_inner` reads `app_settings` to clear
/// the per-node semantic-turn key (`SEMANTIC_TURN_KEY_PREFIX`) introduced by
/// the semantic-attention lifecycle PR — the table must exist or the
/// `DELETE FROM app_settings ...` line panics with "no such table". Every
/// other DB test fixture in this crate (e.g. `agent_node_tests.rs`,
/// `circuit_tests.rs`) creates the same `(key TEXT PRIMARY KEY, value TEXT
/// NOT NULL)` shape; this fixture was the lone holdout.
fn pending_removal_schema() -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "
        CREATE TABLE agent_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mesh_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            path TEXT NOT NULL,
            branch TEXT NOT NULL DEFAULT 'main',
            env TEXT NOT NULL DEFAULT 'windows',
            provider TEXT NOT NULL DEFAULT 'anthropic',
            status TEXT NOT NULL DEFAULT 'idle',
            cli_session_id TEXT,
            worktree_name TEXT,
            source_issue INTEGER,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE pending_worktree_removals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            worktree_path TEXT NOT NULL UNIQUE,
            node_name TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            attempt_count INTEGER NOT NULL DEFAULT 0,
            last_attempt_at INTEGER NOT NULL DEFAULT 0,
            last_operation TEXT,
            last_error TEXT,
            retry_not_before INTEGER NOT NULL DEFAULT 0,
            notified_error TEXT,
            notified_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        INSERT INTO agent_nodes (id, mesh_id, name, path) VALUES (42, 1, 'bold-keen-brook', '/repo');
        ",
    )
    .unwrap();
    conn
}

/// Closing a node with a worktree must delete the row AND record the pending
/// removal in one go — that durable record is what lets the UI drop the node
/// instantly while the disk cleanup runs later.
#[test]
fn close_deletes_row_and_enqueues_removal() {
    let conn = pending_removal_schema();

    crate::db::delete_agent_node_enqueueing_removal_inner(
        &conn,
        42,
        Some(("/repo/.claude/worktrees/bold-keen-brook", "bold-keen-brook")),
    )
    .unwrap();

    let node_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM agent_nodes WHERE id = 42", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(node_count, 0, "node row must be gone immediately");

    let pending = crate::db::list_pending_worktree_removals_inner(&conn).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(
        pending[0].worktree_path,
        "/repo/.claude/worktrees/bold-keen-brook"
    );
    assert_eq!(pending[0].node_name, "bold-keen-brook");
}

/// An in-place node (no worktree) closes without queueing any cleanup.
#[test]
fn close_without_worktree_enqueues_nothing() {
    let conn = pending_removal_schema();

    crate::db::delete_agent_node_enqueueing_removal_inner(&conn, 42, None).unwrap();

    assert!(crate::db::list_pending_worktree_removals_inner(&conn)
        .unwrap()
        .is_empty());
}

/// Re-enqueuing the same path (e.g. a retry after a failed drain) is a no-op,
/// not a duplicate — the queue holds at most one entry per worktree.
#[test]
fn enqueue_is_idempotent_per_path() {
    let conn = pending_removal_schema();

    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/wt", "n").unwrap();
    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/wt", "n").unwrap();

    assert_eq!(
        crate::db::list_pending_worktree_removals_inner(&conn)
            .unwrap()
            .len(),
        1
    );
}

/// A successful drain dequeues exactly the path it cleaned, leaving others.
#[test]
fn delete_pending_removes_only_named_path() {
    let conn = pending_removal_schema();
    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/a", "a").unwrap();
    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/b", "b").unwrap();

    crate::db::delete_pending_worktree_removal_inner(&conn, "/repo/a").unwrap();

    let remaining = crate::db::list_pending_worktree_removals_inner(&conn).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].worktree_path, "/repo/b");
}

// --- Blocked cleanup bookkeeping (issue #2139) ---

/// A blocked cleanup must be diagnosable from the queue row alone: which step
/// failed, the OS error, when it was attempted and when the drain may retry.
/// Without this persistence a stuck worktree is just "still queued" and the
/// user has nothing to act on.
#[test]
fn record_failure_persists_operation_error_and_backoff() {
    let conn = pending_removal_schema();
    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/wt-blocked", "wt-blocked").unwrap();

    crate::db::record_pending_removal_failure_inner(
        &conn,
        "/repo/wt-blocked",
        "rename-worktree-to-staging",
        "being used by another process (os error 32)",
        1_700_000_000_000,
        1_700_000_030_000,
    )
    .unwrap();

    let row = list_pending(&conn);
    assert_eq!(row.attempt_count, 1, "one failed attempt recorded");
    assert_eq!(row.last_attempt_at, 1_700_000_000_000);
    assert_eq!(
        row.last_operation.as_deref(),
        Some("rename-worktree-to-staging"),
        "the failed step must survive — it is what the user acts on"
    );
    assert!(row.last_error.as_deref().unwrap().contains("os error 32"));
    assert_eq!(
        row.retry_not_before, 1_700_000_030_000,
        "the backoff deadline must be readable by the drain"
    );
    assert_eq!(row.notified_error, None, "a failure is not a notification");
}

/// Repeated failures of the same blocker grow the attempt count rather than
/// resetting it: the count is what tells the user (and the log) how long this
/// has been blocked.
#[test]
fn record_failure_accumulates_the_attempt_count() {
    let conn = pending_removal_schema();
    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/wt", "wt").unwrap();

    for attempt in 1..=3 {
        crate::db::record_pending_removal_failure_inner(
            &conn,
            "/repo/wt",
            "delete-staged-worktree",
            "access is denied",
            1_000 * attempt,
            0,
        )
        .unwrap();
    }

    let row = list_pending(&conn);
    assert_eq!(row.attempt_count, 3, "attempt history must accumulate");
    assert_eq!(row.last_attempt_at, 3_000, "the newest attempt wins");
}

/// Re-enqueueing a path that already sits in the queue must not erase the
/// failure bookkeeping — a close retried while a cleanup is blocked keeps the
/// evidence rather than resetting it.
#[test]
fn re_enqueue_preserves_existing_failure_bookkeeping() {
    let conn = pending_removal_schema();
    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/wt", "wt").unwrap();
    crate::db::record_pending_removal_failure_inner(
        &conn,
        "/repo/wt",
        "rename-worktree-to-staging",
        "os error 32",
        500,
        900,
    )
    .unwrap();

    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/wt", "wt").unwrap();

    let row = list_pending(&conn);
    assert_eq!(
        row.attempt_count, 1,
        "re-enqueue must not reset the attempt count"
    );
    assert_eq!(
        row.last_operation.as_deref(),
        Some("rename-worktree-to-staging"),
        "re-enqueue must not wipe the failure record"
    );
    assert_eq!(
        row.retry_not_before, 900,
        "re-enqueue must not clear the backoff"
    );
}

/// The notification signature is what suppresses repeated warnings. Recording a
/// notification for one blocker must not suppress a *different* blocker, and the
/// same blocker stays quiet only until the re-notify window has passed.
#[test]
fn notification_signature_distinguishes_different_blockers_and_expires() {
    let conn = pending_removal_schema();
    let path = "/repo/wt";
    const NOW: i64 = 1_000_000;
    crate::db::enqueue_worktree_removal_inner(&conn, path, "wt").unwrap();
    crate::db::mark_pending_removal_notified_inner(
        &conn,
        path,
        "rename-worktree-to-staging: os error 32",
        NOW,
    )
    .unwrap();
    let mut row = list_pending(&conn);
    row.notified_error = Some("rename-worktree-to-staging: os error 32".to_string());
    row.notified_at = NOW;

    assert!(
        row.already_notified("rename-worktree-to-staging", "os error 32", NOW + 1),
        "the same blocker is already known to the user — no repeat warning"
    );
    assert!(
        !row.already_notified("delete-staged-worktree", "os error 32", NOW + 1),
        "a different failed step is new information and must warn"
    );
    assert!(
        !row.already_notified("rename-worktree-to-staging", "access is denied", NOW + 1),
        "a different OS error is new information and must warn"
    );
    // An hour later the same block is worth a reminder: a user who dismissed the
    // dialog must not be silenced forever.
    assert!(
        !row.already_notified(
            "rename-worktree-to-staging",
            "os error 32",
            NOW + crate::models::RE_NOTIFY_BLOCKER_MS
        ),
        "an unchanged blocker becomes a reminder once the window has passed"
    );
}

/// A user-initiated retry ignores the backoff, but the row it reads back must
/// still be due when the backoff has elapsed — that is the whole point of
/// persisting a deadline rather than "try again later" in memory.
#[test]
fn retry_due_reads_the_persisted_backoff_deadline() {
    let conn = pending_removal_schema();
    crate::db::enqueue_worktree_removal_inner(&conn, "/repo/wt", "wt").unwrap();

    let row = list_pending(&conn);
    assert!(row.retry_due(0), "a never-attempted row is due immediately");

    crate::db::record_pending_removal_failure_inner(
        &conn,
        "/repo/wt",
        "rename-worktree-to-staging",
        "os error 32",
        1_000,
        60_000,
    )
    .unwrap();

    let row = list_pending(&conn);
    assert!(!row.retry_due(1_000), "inside the backoff window: not due");
    assert!(row.retry_due(60_000), "at the deadline: due");
    assert!(row.retry_due(60_001), "past the deadline: due");
}

fn list_pending(conn: &rusqlite::Connection) -> crate::models::PendingWorktreeRemoval {
    let rows = crate::db::list_pending_worktree_removals_inner(conn).unwrap();
    assert_eq!(rows.len(), 1, "exactly one queued removal");
    rows.into_iter().next().unwrap()
}

// --- Manual warm-pool slug adoption (#1080) ---

/// A Manual warm-pool spawn runs in a directory the *pool* named, not the
/// throwaway slug stage 1 wrote to the row. Adopting that slug has to land
/// BOTH halves in one write:
///
///   * `name` — the identity the user sees, and
///   * `worktree_name` — the column the close path derives the removal
///     directory from (`env::node_worktree_path`).
///
/// #1080 leaked a worktree on every close precisely because only `name` was
/// written. The close path then queued `<mesh>/.claude/worktrees/<stage-1
/// slug>` — a directory that had never existed — and `remove_worktree_inner`
/// returns `Ok(())` for a missing path, so the bogus removal was dequeued as
/// a success while the real worktree stayed on disk. No error, no retry, no
/// `worktree-cleanup-failed` event.
///
/// One UPDATE rather than two calls is deliberate: these are two halves of a
/// single adoption, and the bug was exactly the two halves drifting apart.
#[test]
fn adopting_manual_pool_slug_sets_both_name_and_worktree_name() {
    let conn = pending_removal_schema();
    conn.execute(
        "INSERT INTO agent_nodes (id, mesh_id, name, path, worktree_name) \
         VALUES (7, 1, 'tidy-sorrowful-nautilus', '/repo', 'tidy-sorrowful-nautilus')",
        [],
    )
    .unwrap();

    crate::db::adopt_manual_pool_slug_inner(&conn, 7, "utopian-repulsive-manatee").unwrap();

    let (name, worktree_name): (String, Option<String>) = conn
        .query_row(
            "SELECT name, worktree_name FROM agent_nodes WHERE id = 7",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();

    assert_eq!(
        name, "utopian-repulsive-manatee",
        "the display name must adopt the pool slug so the row matches the directory"
    );
    assert_eq!(
        worktree_name.as_deref(),
        Some("utopian-repulsive-manatee"),
        "worktree_name must adopt the pool slug too — the close path derives the \
         removal directory from this column, so a stale value silently leaks the \
         real worktree (#1080)"
    );
}

/// Adoption must not touch any row but its own. Asserts on the named
/// row's new state AND on a sibling row's unchanged state — either
/// alone would let a missing `WHERE id` regression pass.
#[test]
fn adopting_manual_pool_slug_touches_only_the_named_row() {
    let conn = pending_removal_schema();
    conn.execute(
        "INSERT INTO agent_nodes (id, mesh_id, name, path, worktree_name)          VALUES (8, 1, 'other-node', '/repo', 'other-slug')",
        [],
    )
    .unwrap();

    // Row 42 is seeded by `pending_removal_schema`.
    crate::db::adopt_manual_pool_slug_inner(&conn, 42, "claimed-slug").unwrap();

    let (other_name, other_worktree_name): (String, Option<String>) = conn
        .query_row(
            "SELECT name, worktree_name FROM agent_nodes WHERE id = 8",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(other_name, "other-node", "sibling name must be untouched");
    assert_eq!(
        other_worktree_name.as_deref(),
        Some("other-slug"),
        "sibling worktree_name must be untouched"
    );

    let (name42, worktree_name42): (String, Option<String>) = conn
        .query_row(
            "SELECT name, worktree_name FROM agent_nodes WHERE id = 42",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        name42, "claimed-slug",
        "the named row's name must be adopted"
    );
    assert_eq!(
        worktree_name42.as_deref(),
        Some("claimed-slug"),
        "the named row's worktree_name must be adopted"
    );
}

/// Issue #249 regression pin: a v6 DB (post-`projects`→`meshes` rename,
/// has `meshes` + `agent_nodes` but no v8+ columns) must upgrade cleanly
/// to the current schema in one `evolve_to` call. Pre-#249 the v8+
/// column adds lived in the version-gated ladder gated on the pre-v6
/// `projects` table — v6+ upgrades were structurally impossible (the
/// comment at `db/mod.rs:101-106` warned future developers not to
/// "fix" the guard). Post-#249 the runner's version-gated pass handles
/// v6+ upgrades via the column registry, and the always-pass walk
/// catches any column a build might have missed.
///
/// A second `evolve_to` call must be a no-op (every column ALTER is
/// gated on `pragma_table_info`, every backfill on its `app_settings`
/// flag, every AlwaysStep is naturally idempotent). This is the
/// single-test equivalent of every `ensure_*` safety net running
/// concurrently — a regression here means the runner lost either its
/// column-add idempotency or its version-bump gate.
#[test]
fn evolve_to_handles_v6_to_current_upgrade() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();

    // v6-shape schema: `meshes` + `agent_nodes` exist with the v6
    // column set, but every v8+ column is missing. No `app_settings`
    // key — `current_version()` returns 0 so the version-gated pass
    // walks every entry in the registry.
    conn.execute_batch(
        "
        CREATE TABLE meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            layout TEXT NOT NULL DEFAULT 'grid',
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE agent_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mesh_id INTEGER NOT NULL REFERENCES meshes(id),
            name TEXT NOT NULL,
            path TEXT NOT NULL,
            branch TEXT NOT NULL DEFAULT 'main',
            env TEXT NOT NULL DEFAULT 'windows',
            provider TEXT NOT NULL DEFAULT 'anthropic',
            status TEXT NOT NULL DEFAULT 'idle',
            cli_session_id TEXT,
            worktree_name TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO meshes (id, name, path) VALUES (1, 'legacy', '/tmp/legacy');
        INSERT INTO agent_nodes (id, mesh_id, name, path) VALUES (1, 1, 'a', '/tmp/legacy/a');
        ",
    )
    .unwrap();

    // Sanity: every column the registry knows about for `meshes` and
    // `agent_nodes` is missing BEFORE the upgrade. The projection
    // must be the full registry set, not just a subset — a future
    // column that forgets to land in `SPECS` slips past this pin.
    let missing_meshes_columns: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT name FROM pragma_table_info('meshes')")
            .unwrap();
        let present: HashSet<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        crate::db::migrations::mesh_column_specs()
            .iter()
            .filter(|c| !present.contains(c.column))
            .map(|c| c.column.to_string())
            .collect()
    };
    assert!(
        missing_meshes_columns.len() >= 20,
        "a v6 DB must be missing at least 20 columns from the current registry \
         (this guards against the runner's mesh subset silently regressing); \
         missing so far: {:?}",
        missing_meshes_columns
    );

    // Act: upgrade to current. First call does the work.
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

    // Assert: every mesh column the registry lists exists on the
    // table. (For agent_nodes the column set is the same; the
    // `mesh_column_specs` subset is the cheaper pin because the
    // projection is built from it.)
    let present_after: HashSet<String> = conn
        .prepare("SELECT name FROM pragma_table_info('meshes')")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    let still_missing: Vec<&'static str> = crate::db::migrations::mesh_column_specs()
        .iter()
        .filter(|c| !present_after.contains(c.column))
        .map(|c| c.column)
        .collect();
    assert!(
        still_missing.is_empty(),
        "every registry column must exist after evolve_to; missing: {:?}",
        still_missing
    );

    // Assert: schema_version is now current.
    let v: i32 = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'schema_version'",
            [],
            |row| row.get::<_, String>(0).map(|s| s.parse().unwrap_or(0)),
        )
        .unwrap_or(0);
    assert_eq!(v, crate::db::migrations::SCHEMA_VERSION as i32);

    // Assert: the v6 mesh + agent_node row survived. (Read via the
    // projection's COALESCE shape so the freshly-added nullable
    // columns don't break the read.)
    let legacy_name: String = conn
        .query_row("SELECT name FROM meshes WHERE id = 1", [], |row| row.get(0))
        .unwrap();
    assert_eq!(legacy_name, "legacy");
    let node_name: String = conn
        .query_row("SELECT name FROM agent_nodes WHERE id = 1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(node_name, "a");

    // Assert: a v24-era mesh (worktree-enabled) had its
    // `pre_spawn_pool_size` flipped from the v22 ALTER-time default
    // (0) to the v24 default (1) by the one-shot backfill — the
    // pre-#249 `ensure_pool_default_backfill` path, now an entry in
    // `migrations::ONE_SHOT_BACKFILLS`.
    let pool_size: i32 = conn
        .query_row(
            "SELECT pre_spawn_pool_size FROM meshes WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    // The test mesh has no explicit `use_worktree`, so the column's
    // inline default (1) applies. (The v24 backfill's worktree-
    // enabled filter `COALESCE(use_worktree, 1) = 1` also flips it
    // to 1 — both paths converge.)
    assert_eq!(
        pool_size, 1,
        "v22 ALTER-time default 0 must flip to v24 default 1"
    );

    // Idempotent: a second call must be a no-op (no error, no
    // duplicate-column, no backfill re-flip).
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    let pool_size_after: i32 = conn
        .query_row(
            "SELECT pre_spawn_pool_size FROM meshes WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        pool_size_after, 1,
        "second evolve_to must not re-run the backfill and clobber a user's explicit 0"
    );
}

// ----- v19 Spawn Option composite-id migration (issue #575) ----------
//
// The migration is split into two blocks: a first-class block
// (hardcoded SQL for 'minimax'/'kimi') that runs from `db::init` and
// is preferences-independent, and a custom-account block that needs
// the live `Vec<ProviderAccount>` and runs from `lib.rs::setup` after
// `preferences::init`. The tests below pin both blocks against an
// in-memory schema, and the order-of-operations invariant (custom
// account rows that exist *before* the migration must be rewritten
// to `claude:<id>`).

/// Helper: build a v18 schema with `agent_nodes` populated by rows
/// the v19 migration should rewrite. Returns the connection so each
/// test can verify the post-migration state.
fn v19_setup_with_legacy_rows() -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            layout TEXT NOT NULL DEFAULT 'grid',
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO meshes (name, path) VALUES ('m', '/tmp/m');

        CREATE TABLE IF NOT EXISTS agent_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mesh_id INTEGER NOT NULL REFERENCES meshes(id),
            name TEXT NOT NULL,
            path TEXT NOT NULL,
            branch TEXT NOT NULL DEFAULT 'main',
            env TEXT NOT NULL DEFAULT 'windows',
            provider TEXT NOT NULL DEFAULT 'anthropic',
            status TEXT NOT NULL DEFAULT 'idle',
            cli_session_id TEXT,
            worktree_name TEXT,
            use_worktree INTEGER NOT NULL DEFAULT 1,
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            status_changed_at TEXT NOT NULL DEFAULT (datetime('now')),
            source_pr INTEGER,
            head_repo_owner TEXT,
            head_repo_clone_url TEXT,
            source_pr_pinned_sha TEXT
        );
        -- Legacy bare ids the v19 migration should rewrite.
        INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'minimax');
        INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'kimi');
        -- Custom bare account id (e.g. user-typed 'deepseek') — rewritten by the
        -- custom-account block when the live preferences list includes it.
        INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'deepseek');
        -- Native harness ids — left alone by the migration.
        INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'claude');
        INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'codex');
        INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'terminal');
        -- Already-migrated composite id — should be left alone.
        INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'claude:minimax');
        ",
    ).unwrap();
    conn
}

/// Helper: read the `provider` column of every `agent_nodes` row in id order.
fn v19_read_providers(conn: &rusqlite::Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT provider FROM agent_nodes ORDER BY id ASC")
        .unwrap();
    stmt.query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect()
}

/// Pin the first-class rewrite block: `minimax` bare ids are rewritten
/// to `claude:minimax`; native harness ids (`claude`, `codex`,
/// `terminal`) and already-migrated composite ids are left untouched.
/// `kimi` was removed from this block by wayfinder #918: Kimi Code is now
/// a native self-auth harness, so bare `kimi` rows resolve to
/// `Provider::Kimi` via `from_db_str` without a rewrite. This block is
/// preferences-independent and safe to run from `db::init` (lives in
/// `db::migrations::AlwaysStep::RewriteAgentNodeProviderId` post-#249).
#[test]
fn v19_first_class_migration_rewrites_minimax_only() {
    let conn = v19_setup_with_legacy_rows();
    // First call to `evolve_to` creates `app_settings` (via
    // `current_version`'s self-sufficient CREATE TABLE IF NOT EXISTS)
    // and brings the schema forward to current, including the
    // version-gated column adds (none of which this v18-shape schema
    // is missing) and the always-pass `RewriteAgentNodeProviderId`
    // rewrite.
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

    let providers = v19_read_providers(&conn);
    // 7 rows: minimax, kimi, deepseek, claude, codex, terminal, claude:minimax
    // After first-class block: claude:minimax, kimi (native now, #918),
    // deepseek, claude, codex, terminal, claude:minimax
    assert_eq!(
        providers,
        vec![
            "claude:minimax", // minimax → claude:minimax
            "kimi",           // kimi left bare — resolves to native Kimi Code (#918)
            "deepseek",       // custom — NOT rewritten by the first-class block
            "claude",         // native — left alone
            "codex",          // native — left alone
            "terminal",       // native — left alone
            "claude:minimax", // already composite — left alone
        ]
    );
}

/// Pin the custom-account rewrite block: a bare `claude_compatible`
/// custom account id is rewritten to `claude:<id>`, but only when
/// the live account list includes it AND `enabled == true`.
/// Disabled custom accounts are left bare (intentional — see the
/// migration doc-comment).
#[test]
fn v19_custom_account_migration_rewrites_enabled_custom_ids() {
    use crate::preferences::{BillingMode, ProviderAccount};

    let conn = v19_setup_with_legacy_rows();
    let accounts = vec![
        ProviderAccount {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            enabled: true,
            billing_mode: BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk-test".to_string()),
        },
        // A disabled custom account: NOT rewritten.
        ProviderAccount {
            id: "disabled-bot".to_string(),
            name: "Disabled Bot".to_string(),
            enabled: false,
            billing_mode: BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk-test".to_string()),
        },
    ];
    // Add a row for the disabled custom account to test the filter.
    conn.execute(
        "INSERT INTO agent_nodes (mesh_id, name, path, provider) VALUES (1, 'm', '/tmp/m', 'disabled-bot')",
        [],
    ).unwrap();

    crate::db::migrate_agent_node_provider_id_custom_accounts(&conn, &accounts).unwrap();

    let providers = v19_read_providers(&conn);
    // After custom-account block: the deepseek row is rewritten;
    // disabled-bot stays bare (filtered out by `a.enabled`).
    let deepseek = providers.iter().find(|p| p.contains("deepseek")).unwrap();
    assert_eq!(deepseek, "claude:deepseek");
    let disabled = providers.iter().find(|p| p.contains("disabled")).unwrap();
    assert_eq!(
        disabled, "disabled-bot",
        "disabled custom account must stay bare"
    );
}

/// Idempotency: re-running the custom-account block on a v19+ DB
/// is a no-op (the `NOT LIKE '%:%'` guard skips already-migrated
/// rows). This is the contract `lib.rs::setup` relies on when it
/// re-runs the safety net on every launch.
#[test]
fn v19_custom_account_migration_is_idempotent() {
    use crate::preferences::{BillingMode, ProviderAccount};

    let conn = v19_setup_with_legacy_rows();
    let accounts = vec![ProviderAccount {
        id: "deepseek".to_string(),
        name: "DeepSeek".to_string(),
        enabled: true,
        billing_mode: BillingMode::PayAsYouGo,
        claude_compatible: true,
        api_key: Some("sk-test".to_string()),
    }];

    crate::db::migrate_agent_node_provider_id_custom_accounts(&conn, &accounts).unwrap();
    let after_first = v19_read_providers(&conn);
    crate::db::migrate_agent_node_provider_id_custom_accounts(&conn, &accounts).unwrap();
    let after_second = v19_read_providers(&conn);

    assert_eq!(
        after_first, after_second,
        "re-running the migration must not change the providers column"
    );
}

// ----- mesh-default composite-id safety net (issue follow-up to #575) -----
//
// The v19 first-class block rewrote `agent_nodes.provider` from
// bare → composite but never touched `meshes.default_provider`. A
// pre-#575 mesh whose default was set to `"minimax"` keeps the legacy
// bare form after upgrade, which silently routes through
// `resolve_provider_env` to the keyed MiniMax **account** — spawning
// Claude CLI sessions against MiniMax's endpoint even when the user
// never picked MiniMax-via-Claude.
//
// `ensure_mesh_default_provider_normalized` is the safety net that
// closes this gap. The tests below pin its rewrite rules against a
// v18-shape `meshes` schema.

/// Helper: build a `meshes` table populated with the legacy bare
/// forms the safety net should rewrite, plus rows it must NOT touch.
fn mesh_default_setup_with_legacy_rows() -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "
        CREATE TABLE meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            layout TEXT NOT NULL DEFAULT 'grid',
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            default_provider TEXT
        );
        -- Legacy bare ids the safety net should rewrite.
        INSERT INTO meshes (name, path, default_provider) VALUES ('m1', '/tmp/m1', 'minimax');
        INSERT INTO meshes (name, path, default_provider) VALUES ('m2', '/tmp/m2', 'kimi');
        -- Native harness id — left alone.
        INSERT INTO meshes (name, path, default_provider) VALUES ('m3', '/tmp/m3', 'claude');
        -- Already-migrated composite id — left alone.
        INSERT INTO meshes (name, path, default_provider) VALUES ('m4', '/tmp/m4', 'claude:minimax');
        -- No override — left alone.
        INSERT INTO meshes (name, path) VALUES ('m5', '/tmp/m5');
        ",
    )
    .unwrap();
    conn
}

fn read_mesh_default_providers(conn: &rusqlite::Connection) -> Vec<(String, Option<String>)> {
    let mut stmt = conn
        .prepare("SELECT name, default_provider FROM meshes ORDER BY id ASC")
        .unwrap();
    stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })
    .unwrap()
    .map(|r| r.unwrap())
    .collect()
}

/// Safety net: bare `minimax` / `kimi` mesh defaults are rewritten to
/// `claude:minimax` / `claude:kimi`. Native harness ids, already-
/// composite ids, and NULL defaults are left untouched.
#[test]
fn ensure_mesh_default_provider_normalized_rewrites_bare_to_composite() {
    let conn = mesh_default_setup_with_legacy_rows();

    crate::db::ensure_mesh_default_provider_normalized(&conn).unwrap();

    let got = read_mesh_default_providers(&conn);
    assert_eq!(
        got,
        vec![
            ("m1".into(), Some("claude:minimax".into())), // bare minimax rewritten
            ("m2".into(), Some("kimi".into())),           // bare kimi left alone (#918)
            ("m3".into(), Some("claude".into())),         // native — left alone
            ("m4".into(), Some("claude:minimax".into())), // composite — left alone
            ("m5".into(), None),                          // NULL — left alone
        ],
        "ensure_mesh_default_provider_normalized must rewrite bare minimax only; \
         bare kimi left bare so it resolves to the native Kimi Code harness (#918)"
    );
}

/// Idempotency: re-running the safety net is a no-op on a healthy
/// (already-normalized) DB. Mirrors the v19 first-class migration's
/// `WHERE default_provider IN (...)` guard.
#[test]
fn ensure_mesh_default_provider_normalized_is_idempotent() {
    let conn = mesh_default_setup_with_legacy_rows();
    crate::db::ensure_mesh_default_provider_normalized(&conn).unwrap();
    let after_first = read_mesh_default_providers(&conn);

    crate::db::ensure_mesh_default_provider_normalized(&conn).unwrap();
    let after_second = read_mesh_default_providers(&conn);

    assert_eq!(
        after_first, after_second,
        "re-running the safety net must not change any default_provider"
    );
}

/// Issue #1224 — poison-recovery regression. A panic while holding the
/// writer DB `Mutex` used to permanently poison it: every subsequent
/// caller re-panicked with "poisoned lock" and persistence, preferences,
/// and later writes through `write_conn()` all bricked. The
/// helper `write_conn()` now calls `into_inner()` instead, so the DB stays
/// usable across transient panics.
///
/// This test pins that path against the actual singleton. The `DB`
/// OnceCell is process-wide, so the poison sets the global state for
/// every other test in the binary — that's the bug class the issue
/// describes. The recovery helper must hand back a usable guard, and
/// a round-trip read must still see the rows we wrote.
#[test]
fn write_conn_recovers_from_poison() {
    // A per-test database (issue #2048). Poisoning the process-global
    // `OnceCell` instead would leave a poisoned writer installed for every
    // other test in the binary — the shared state this seam exists to remove.
    let _db = crate::db::test_support::isolated();

    // Poison the singleton. `catch_unwind` keeps the test binary alive;
    // the panic payload is the assertion that the inner path panicked.
    let poison_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = crate::db::write_conn();
        panic!("intentional db singleton poison for issue #1224 regression test");
    }));
    assert!(
        poison_result.is_err(),
        "test fixture must panic to poison the DB mutex"
    );

    // After the panic, locking the writer with `lock().unwrap()` would now
    // return `Err(Poisoned)` for every subsequent caller until the
    // process restarts. The recovery helper must hand back a usable
    // guard, and the underlying `Connection` must still answer
    // queries correctly. We round-trip through a write+read pair so
    // the test fails loudly if the recovery shape regresses.
    crate::db::write_conn()
        .execute(
            "CREATE TABLE IF NOT EXISTS issue_1224_poison_probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL)",
            [],
        )
        .unwrap();
    crate::db::write_conn()
        .execute(
            "INSERT OR REPLACE INTO issue_1224_poison_probe (id, label) VALUES (1, 'after-poison')",
            [],
        )
        .unwrap();
    let label: String = crate::db::write_conn()
        .query_row(
            "SELECT label FROM issue_1224_poison_probe WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        label, "after-poison",
        "DB writes must survive the poison (issue #1224)"
    );

    // No cleanup needed: the database is this test's own, so the probe table
    // it leaves behind dies with the guard and cannot be observed by a sibling
    // test. That was the point of moving off the process-global database.
}

/// Issue #1383: hold an uncommitted writer transaction open and require a
/// pooled read to finish before that transaction is released. A regression
/// to one process-wide connection blocks until the timeout.
#[test]
fn reader_pool_reads_while_writer_transaction_is_active() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-writer-concurrency.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute_batch(
            "CREATE TABLE probe (value INTEGER NOT NULL);
             INSERT INTO probe (value) VALUES (1);",
        )
        .unwrap();
    let readers = super::ReaderPool::open(&db_path).unwrap();

    let writer_tx = writer.unchecked_transaction().unwrap();
    writer_tx
        .execute("INSERT INTO probe (value) VALUES (2)", [])
        .unwrap();

    let reader = readers
        .checkout()
        .expect("pooled read must not wait for the active writer transaction");
    let count: i64 = reader
        .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get(0))
        .expect("pooled read must not wait for the active writer transaction");
    assert_eq!(count, 1, "reader must see the last committed WAL snapshot");
    drop(reader);

    writer_tx.rollback().unwrap();
}

#[test]
fn reader_pool_serves_a_second_reader_while_the_first_is_checked_out() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-reader-concurrency.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let readers = super::ReaderPool::open(&db_path).unwrap();

    let first_reader = readers.checkout().unwrap();
    let mut first_statement = first_reader.prepare("SELECT value FROM probe").unwrap();
    let mut first_rows = first_statement.query([]).unwrap();

    assert!(
        readers.available.try_lock().is_some(),
        "a checked-out reader must not hold the pool's bookkeeping lock"
    );
    let second_reader = readers
        .checkout()
        .expect("a checked-out reader must not serialize another reader");
    let count: i64 = second_reader
        .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get(0))
        .expect("a checked-out reader must not serialize another reader");
    assert_eq!(count, 0);
    drop(second_reader);

    assert!(first_rows.next().unwrap().is_none());
}

#[test]
fn reader_pool_connections_reject_writes() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("read-only-pool.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();

    let readers = super::ReaderPool::open(&db_path).unwrap();
    let reader = readers.checkout().unwrap();
    assert!(
        reader
            .execute("INSERT INTO probe (value) VALUES (1)", [])
            .is_err(),
        "reader-pool handles must be enforced read-only by SQLite"
    );
}

#[test]
fn reader_pool_times_out_when_exhausted() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-timeout.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let readers = super::ReaderPool::open(&db_path).unwrap();
    let checked_out: Vec<_> = (0..super::READER_POOL_SIZE)
        .map(|_| readers.checkout().unwrap())
        .collect();
    let started = std::time::Instant::now();
    assert!(readers.checkout().is_err());
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
    drop(checked_out);
}

/// Issue #1533: an exhausted pool must report a **typed** busy error, not
/// panic.
///
/// The panic is what killed a macOS laptop's Buildmesh: the accessor used to
/// `expect` the checkout, and a release build panics with `panic = "abort"`,
/// so a momentarily busy pool took the whole process with it. The error is
/// typed (`SQLITE_BUSY`) so a caller can branch on "come back in a moment"
/// instead of matching on prose.
#[test]
fn reader_pool_exhaustion_is_a_typed_busy_error() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-busy.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let readers = super::ReaderPool::open(&db_path).unwrap();
    let checked_out: Vec<_> = (0..super::READER_POOL_SIZE)
        .map(|_| readers.checkout().unwrap())
        .collect();

    let error = match readers.checkout() {
        Ok(_) => panic!("an exhausted pool must report an error, not a reader"),
        Err(error) => error,
    };
    assert!(
        crate::db::error::is_busy_error(&error),
        "pool exhaustion must be a typed BUSY error, got: {error}"
    );
    assert_eq!(
        error.to_string(),
        super::READER_POOL_BUSY_MESSAGE,
        "the user-facing copy must say the database is busy and that a retry may work"
    );

    // The same condition, one layer up: a caller holding a `DbError` reaches
    // the same answer through the transparent `Sql` variant.
    let wrapped = crate::db::DbError::from(error);
    match &wrapped {
        crate::db::DbError::Sql(inner) => assert!(
            crate::db::error::is_busy_error(inner),
            "a wrapped busy error must still be busy"
        ),
        other => panic!("a busy error must stay a busy error, got {other:?}"),
    }

    // Releasing one reader makes the next checkout succeed — the pool
    // recovers, which is what makes "busy" a retryable answer.
    drop(checked_out);
    assert!(
        readers.checkout().is_ok(),
        "a released reader must serve the next waiter"
    );
}

/// Issue #1533: the checkout deadline is **absolute**.
///
/// The old loop re-armed the full timeout on every wakeup, so a spurious
/// condvar notification could stretch a nominal one-second wait across
/// several seconds — a caller could be parked far longer than the budget it
/// was promised.
///
/// The test drives the pool's **injected clock** rather than a stopwatch: the
/// notifier advances the clock by one tick at a time, and the assertion is
/// that the wait ended at the deadline — one budget of clock, not one budget
/// per wakeup. A wall-clock ceiling would fail on a loaded runner even when
/// the implementation is correct.
///
/// The notifier is *paced by the waiter*: a tick is only handed out after the
/// waiter has read the clock since the previous one. That keeps the clock from
/// running ahead of the waiter, so the measured wait is the waiter's and not
/// the scheduler's. Without the pacing, a waiter that the runner had not
/// scheduled yet would find the clock already past the deadline — a correct
/// implementation failing on a busy machine.
///
/// **The clock and the condvar wait must not disagree about time** (issue
/// #2552). The pool spends the clock's remaining budget as a *real* timeout,
/// so a tick that is small in real terms makes the wait end on the runner's
/// clock rather than on the deadline: the notifier thread can be scheduled
/// late, the real timeout expires first, and a pool that behaved correctly
/// fails the test. The tick and the notification are what keep that apart:
///
/// - The tick is a **second**, so the real timeout the pool spends is seconds
///   too and the notifier has seconds of slack to deliver its wakeups. The
///   wait still costs milliseconds, because the notifier wakes the waiter
///   long before the timeout is due.
/// - The notifier keeps waking the waiter until the waiter has **read** the
///   tick it handed out. A single notification can be dropped: parking_lot
///   does not buffer notifications, so a wakeup that lands between the
///   waiter's clock read and its park leaves the waiter waiting out the real
///   timeout instead of the deadline.
///
/// The notifier also gives up rather than wait forever: a pool that stops
/// reading the clock has to fail this test, not hang it, and a pool that
/// reads past one deadline is spending more than one budget on the wait —
/// the shape a pool that re-arms its budget on each wakeup takes — so the
/// test reports that as soon as it sees it.
///
/// With both in place the readings are the waiter's own: they advance a tick
/// at a time and stop at the deadline. The assertion is therefore about the
/// pool — one deadline, not one per wakeup — and not about how quickly the
/// runner scheduled two threads.
#[test]
fn reader_pool_wait_ends_at_one_deadline_however_often_it_is_woken() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-deadline.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();

    // The pool's clock: the test advances it, so "time passing" is a fact the
    // test owns rather than something the runner's scheduling decides. The
    // clock counts ticks, and each reading is recorded, so the test can see
    // *when* the pool looked at the time and not only what it saw.
    //
    // The tick is a second rather than the hundred milliseconds an earlier
    // version used: the pool spends the clock's remaining budget as a real
    // condvar timeout, so a small tick made the wait end on the runner's
    // clock instead of on the deadline (issue #2552).
    let budget = std::time::Duration::from_secs(3);
    let tick = std::time::Duration::from_secs(1);
    let tick_ms = tick.as_millis() as u64;
    let budget_ticks = budget.as_millis() as u64 / tick_ms;
    let base = std::time::Instant::now();
    let ticks = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let seen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let readings = std::sync::Arc::new(parking_lot::Mutex::new(Vec::<u64>::new()));
    let clock = {
        let ticks = ticks.clone();
        let seen = seen.clone();
        let readings = readings.clone();
        move || {
            let tick = ticks.load(Ordering::Relaxed);
            seen.store(tick, Ordering::Relaxed);
            readings.lock().push(tick);
            base + std::time::Duration::from_millis(tick * tick_ms)
        }
    };
    let readers =
        super::ReaderPool::open_sized_with_clock(&db_path, 1, budget, std::sync::Arc::new(clock))
            .unwrap();
    let held = readers.checkout().unwrap();
    // The successful checkout read the clock as well; the readings that
    // matter are the ones the failing wait takes.
    readings.lock().clear();

    // The notifier: a bounded burst of spurious wakeups, each advancing the
    // clock by one tick. Bounded, and abandoned when the waiter stops reading
    // the clock, so a waiter that re-armed its budget on each wakeup still
    // finishes the test rather than hanging in it.
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    std::thread::scope(|scope| {
        let readers = &readers;
        let ticks = ticks.clone();
        let seen = seen.clone();
        let readings = readings.clone();
        let notifier_done = done.clone();
        scope.spawn(move || {
            for step in 1..=20u64 {
                if notifier_done.load(Ordering::Relaxed) {
                    break;
                }
                ticks.store(step, Ordering::Relaxed);
                // Keep waking the waiter until it has read this tick. One
                // notification can be dropped — parking_lot does not buffer
                // notifications — so a wakeup that lands between the waiter's
                // clock read and its park would leave the waiter waiting out
                // the real timeout instead of the deadline (issue #2552).
                //
                // The waiter gets the whole budget plus a tick of real time to
                // read the clock, and the burst stops when it does not: a pool
                // that stops reading the clock has to fail this test, not hang
                // it.
                let give_up = std::time::Instant::now() + budget + tick;
                let mut observed = false;
                while std::time::Instant::now() < give_up {
                    let seen = seen.load(Ordering::Relaxed);
                    if seen >= step {
                        observed = true;
                        break;
                    }
                    // The pool has read past one deadline: it is spending
                    // more than one budget on the wait. Stop handing out
                    // ticks, so the wait ends on the pool's own timeout and
                    // the test reports that instead of stretching across the
                    // burst.
                    let overrun = {
                        let readings = readings.lock();
                        match readings.first() {
                            Some(start) => seen > start + budget_ticks + 1,
                            None => false,
                        }
                    };
                    if overrun {
                        break;
                    }
                    readers.ready.notify_one();
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                if !observed {
                    break;
                }
            }
        });

        let error = match readers.checkout() {
            Ok(_) => panic!("the pool is exhausted for the whole wait"),
            Err(error) => error,
        };
        done.store(true, Ordering::Relaxed);
        assert!(
            crate::db::error::is_busy_error(&error),
            "the wait must end as a typed busy error, got: {error}"
        );
    });

    // One deadline, not one per wakeup: the waiter reached the deadline and
    // stopped there, however often the pool was woken. The tick in flight
    // when the deadline was reached is the only slack allowed.
    //
    // The readings are the waiter's own: the notifier hands out one tick at
    // a time and only after the waiter has read the previous one, so the
    // readings advance a tick at a time. The first reading at or past the
    // deadline is therefore the deadline itself.
    let readings = readings.lock().clone();
    let started = readings[0];
    let deadline_tick = started + budget_ticks;
    let decision = readings
        .iter()
        .position(|tick| *tick >= deadline_tick)
        .unwrap_or_else(|| {
            panic!("the waiter never reached the deadline, its readings were {readings:?}")
        });
    assert!(
        readings.len() >= 5,
        "the waiter must have been woken repeatedly, its readings were {readings:?}"
    );
    let waited = std::time::Duration::from_millis((readings[decision] - started) * tick_ms);
    assert!(
        waited >= budget,
        "the waiter must have reached the deadline, the clock reached {waited:?} \
         for a {budget:?} budget"
    );
    assert!(
        waited <= budget + tick,
        "the wait must end at ONE deadline, not one per wakeup: the clock reached {waited:?} \
         for a {budget:?} budget"
    );
    // The wait as a whole — the reading the timeout path takes included — must
    // stay inside one deadline plus the tick in flight. A pool that spends a
    // budget per wakeup keeps reading the clock past that.
    let span = std::time::Duration::from_millis((readings[readings.len() - 1] - started) * tick_ms);
    assert!(
        span <= budget + tick,
        "the wait must end at ONE deadline, not one per wakeup: the pool's readings were \
         {readings:?}"
    );

    drop(held);
}

/// Issue #1533: the *public* read path under pool exhaustion returns an
/// error — it must not panic, and it must not abort the process.
///
/// This is the crash this issue exists for: the accessor used to `expect`
/// the checkout, so a saturated pool panicked on a runtime worker thread
/// and, in a release build, took the whole application down.
#[test]
fn a_public_read_under_pool_exhaustion_returns_an_error_instead_of_panicking() {
    let _db = crate::db::test_support::isolated();
    let database = crate::db::test_support::installed_db().expect("the isolated database");

    // Hold every reader the isolated pool has.
    let mut held = Vec::new();
    while let Ok(reader) = database.readers.checkout() {
        held.push(reader);
    }
    assert!(
        !held.is_empty(),
        "the isolated database must have at least one reader to hold"
    );

    let error = match crate::db::read_conn() {
        Ok(_) => panic!("a saturated pool must return an error, never a reader"),
        Err(error) => error,
    };
    assert!(
        crate::db::error::is_busy_error(&error),
        "the public accessor must report a typed busy error, got: {error}"
    );
    assert_eq!(error.to_string(), crate::db::READER_POOL_BUSY_MESSAGE);

    drop(held);
}

/// A pool clock the test advances by hand.
///
/// The pool reads time from here, so a lease can be made long and a wait can
/// be measured without the runner sleeping: a wall-clock sleep asserts the
/// machine's speed, not the code's behaviour (`docs/development/rust-conventions.md`
/// asks for an injected time budget rather than a stopwatch).
///
/// `calls` counts how many times the pool has read the clock. The pool reads
/// it when a checkout *starts*, so a test can wait until a particular caller
/// has begun waiting — a state, not a duration.
struct ManualClock {
    clock: super::PoolClock,
    millis: std::sync::Arc<std::sync::atomic::AtomicU64>,
    calls: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

impl ManualClock {
    fn new() -> Self {
        let base = std::time::Instant::now();
        let millis = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let clock = {
            let millis = millis.clone();
            let calls = calls.clone();
            move || {
                calls.fetch_add(1, Ordering::Relaxed);
                base + std::time::Duration::from_millis(millis.load(Ordering::Relaxed))
            }
        };
        Self {
            clock: std::sync::Arc::new(clock),
            millis,
            calls,
        }
    }

    /// Move the pool's clock forward.
    fn advance_to(&self, millis: u64) {
        self.millis.store(millis, Ordering::Relaxed);
    }

    /// How many times the pool has read the clock.
    fn calls(&self) -> u64 {
        self.calls.load(Ordering::Relaxed)
    }
}

/// Wait for a *state*, not for a duration.
///
/// The bound is a safety net: the condition either becomes true (and the
/// wait ends) or the test fails loudly instead of hanging. The poll sleeps
/// rather than spinning — a busy spin steals the CPU the wait is competing
/// for (`docs/development/rust-conventions.md`).
fn wait_until(mut condition: impl FnMut() -> bool) {
    for _ in 0..5_000 {
        if condition() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("the condition never became true");
}

/// Issue #1533: the pool's saturation is observable.
///
/// Without these counters a pool exhaustion was a crash with no explanation;
/// the diagnostics sampler now reports the same numbers, so "every reader was
/// held" and "the slowest holder kept its reader for a second" are facts in
/// the log rather than inferences.
///
/// The lease length is measured on an injected clock, so the assertion is
/// about the code's behaviour rather than about how fast the runner is.
#[test]
fn reader_pool_stats_report_saturation_and_lease_length() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-stats.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let manual = ManualClock::new();
    let readers = super::ReaderPool::open_sized_with_clock(
        &db_path,
        super::READER_POOL_SIZE,
        super::READER_CHECKOUT_TIMEOUT,
        manual.clock.clone(),
    )
    .unwrap();

    let idle = readers.stats();
    assert_eq!(idle.in_use, 0);
    assert_eq!(idle.available, super::READER_POOL_SIZE as u64);
    assert_eq!(idle.checkouts, 0);
    assert_eq!(idle.timeouts, 0);

    let held = readers.checkout().unwrap();
    let busy = readers.stats();
    assert_eq!(busy.in_use, 1);
    assert_eq!(busy.available, super::READER_POOL_SIZE as u64 - 1);
    assert_eq!(busy.checkouts, 1);

    // The lease length is measured, so a reader held across slow work shows
    // up as the reason the pool ran dry. The clock moves by hand: the test
    // asserts the pool's arithmetic, not the runner's speed.
    manual.advance_to(120);
    drop(held);
    let after = readers.stats();
    assert_eq!(after.in_use, 0, "a returned reader must not stay counted");
    assert_eq!(
        after.longest_lease_ms, 120,
        "the lease length must be measured from the grant"
    );
}

#[test]
fn reader_pool_stats_report_recent_lease_p99() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-lease-p99.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let manual = ManualClock::new();
    let readers = super::ReaderPool::open_sized_with_clock(
        &db_path,
        super::READER_POOL_SIZE,
        super::READER_CHECKOUT_TIMEOUT,
        manual.clock.clone(),
    )
    .unwrap();
    let mut millis = 0;
    for index in 0..100 {
        let reader = readers.checkout().unwrap();
        millis += if index == 50 { 150 } else { 10 };
        manual.advance_to(millis);
        drop(reader);
    }
    assert_eq!(readers.stats().lease_p99_ms, 10);
    let reader = readers.checkout().unwrap();
    millis += 150;
    manual.advance_to(millis);
    drop(reader);
    assert_eq!(readers.stats().lease_p99_ms, 150);
    for _ in 0..super::LEASE_SAMPLE_CAPACITY {
        let reader = readers.checkout().unwrap();
        millis += 10;
        manual.advance_to(millis);
        drop(reader);
    }
    assert_eq!(readers.stats().lease_p99_ms, 10);
}

/// Issue #1533: the queueing time before a reader is handed out is **wait**
/// time, not lease time.
///
/// The two are different facts. `longest_wait_ms` says how long a caller
/// queued for a reader; `longest_lease_ms` says how long a reader was held
/// once it was granted. Counting the queueing time as holding time made the
/// slow-lease warning name a reader that was never actually held for long —
/// the diagnostic that exists to explain a dry pool pointed at the wrong
/// thing.
#[test]
fn a_queued_checkout_reports_the_wait_as_a_wait_not_as_a_lease() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-lease.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let manual = ManualClock::new();
    // One reader: the second caller has to queue for it.
    let readers = super::ReaderPool::open_sized_with_clock(
        &db_path,
        1,
        super::READER_CHECKOUT_TIMEOUT,
        manual.clock.clone(),
    )
    .unwrap();

    let held = readers.checkout().unwrap();
    let calls_after_holder = manual.calls();

    std::thread::scope(|scope| {
        let readers = &readers;
        let manual = &manual;
        scope.spawn(move || {
            let reader = readers
                .checkout()
                .expect("the released reader serves the queued caller");
            // The queued caller holds its reader for 500ms of pool time.
            manual.advance_to(800);
            drop(reader);
        });

        // Wait until the queued caller has *started* its checkout: the pool
        // reads the clock when a checkout starts, so its wait is measured
        // from before the clock moves.
        wait_until(|| manual.calls() > calls_after_holder);

        // The holder releases the reader 300ms (of pool time) after taking it.
        manual.advance_to(300);
        drop(held);

        // Keep the queued caller awake. A notification sent before it waits
        // is lost, and it would otherwise sit out the whole real wait.
        wait_until(|| {
            readers.ready.notify_one();
            readers.stats().checkouts >= 2
        });
    });

    let stats = readers.stats();
    assert_eq!(
        stats.longest_wait_ms, 300,
        "the time spent queueing for a reader is reported as a wait"
    );
    assert_eq!(
        stats.longest_lease_ms, 500,
        "the lease counts holding time only: the queued caller held its reader \
         for 500ms, not for the 300ms it waited"
    );
}

#[test]
fn reader_pool_recycles_after_panic_unwind() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-panic.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let readers = super::ReaderPool::open(&db_path).unwrap();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let reader = readers.checkout().unwrap();
        reader.execute_batch("BEGIN").unwrap();
        panic!("intentional reader panic");
    }));
    assert!(result.is_err());
    let reader = readers.checkout().unwrap();
    assert_eq!(
        reader
            .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn reader_pool_queues_ninth_reader_until_a_slot_is_returned() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("reader-contention.db");
    let writer = rusqlite::Connection::open(&db_path).unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let readers = super::ReaderPool::open(&db_path).unwrap();
    let release = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();

    std::thread::scope(|scope| {
        let mut done = Vec::with_capacity(super::READER_POOL_SIZE + 1);
        let readers = &readers;
        for _ in 0..=super::READER_POOL_SIZE {
            let release = std::sync::Arc::clone(&release);
            let ready_tx = ready_tx.clone();
            done.push(scope.spawn(move || {
                let reader = readers.checkout().unwrap();
                ready_tx.send(()).unwrap();
                while !release.load(std::sync::atomic::Ordering::Acquire) {
                    std::thread::yield_now();
                }
                drop(reader);
            }));
        }
        for _ in 0..super::READER_POOL_SIZE {
            ready_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("all initial reader holders must check out promptly");
        }
        release.store(true, std::sync::atomic::Ordering::Release);
        ready_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("the queued ninth reader must check out after a slot is returned");
        for handle in done {
            handle.join().unwrap();
        }
    });
}

#[test]
fn reader_pool_shares_named_memory_uri() {
    let uri = std::path::PathBuf::from("file:reader-shared-memory?mode=memory&cache=shared");
    let writer = rusqlite::Connection::open_with_flags(
        &uri,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
            | rusqlite::OpenFlags::SQLITE_OPEN_URI,
    )
    .unwrap();
    super::apply_connection_pragmas(&writer, false).unwrap();
    writer
        .execute("CREATE TABLE probe (value INTEGER NOT NULL)", [])
        .unwrap();
    let readers = super::ReaderPool::open(&uri).unwrap();
    let reader = readers.checkout().unwrap();
    assert_eq!(
        reader
            .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

/// Issue #1533: a saturated pool hands every caller the typed busy error.
///
/// The mixed-boundary check below proves the same thing end to end; this one
/// pins the accessor itself, so a boundary that starts swallowing the error
/// cannot hide a broken pool.
#[test]
fn a_saturated_pool_answers_every_concurrent_caller_with_a_busy_error() {
    let db = crate::db::test_support::isolated();
    let held = crate::db::test_support::saturate_readers();
    assert!(
        !held.is_empty(),
        "the isolated database must have at least one reader to hold"
    );

    let busy = std::sync::atomic::AtomicUsize::new(0);
    let served = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..9 {
            let handle = db.handle();
            let busy = &busy;
            let served = &served;
            scope.spawn(move || {
                // A spawned thread does not inherit the test's thread-local
                // database; it adopts it by handle.
                let _adopted = crate::db::test_support::adopt(&handle);
                match super::read_conn() {
                    Ok(_reader) => {
                        served.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(error) => {
                        assert!(
                            super::error::is_busy_error(&error),
                            "every caller must get a typed busy error, got: {error}"
                        );
                        assert!(
                            error.to_string().contains(super::READER_POOL_BUSY_MESSAGE),
                            "the busy answer must carry the retryable copy, got: {error}"
                        );
                        busy.fetch_add(1, Ordering::Relaxed);
                    }
                }
            });
        }
    });

    assert_eq!(
        served.load(Ordering::Relaxed),
        0,
        "a saturated pool must not hand out a reader"
    );
    assert_eq!(
        busy.load(Ordering::Relaxed),
        9,
        "every concurrent caller must be told the database is busy"
    );

    drop(held);
}

/// Issue #1533: the mixed-boundary acceptance — the UI, the HTTP route and
/// the background worker, concurrently, against one saturated pool.
///
/// This is the shape that crashed the application — three kinds of caller,
/// three kinds of thread, one small pool — and it is the shape the issue's
/// acceptance asks for. The assertions are per boundary: each one must answer
/// with *its own* retryable shape, and the application must still serve reads
/// once the pool drains.
///
/// A plain `#[tokio::test]` — the current-thread runtime — is the right one
/// here: the offload seam captures this thread's isolated database and adopts
/// it on the blocking pool, and a multi-threaded runtime would run the spawned
/// tasks on threads that have no such install.
#[tokio::test]
async fn the_app_survives_a_saturated_pool_across_its_real_boundaries() {
    let db = crate::db::test_support::isolated();
    crate::db::create_mesh(
        "pool stress",
        &format!("C:/buildmesh-pool-stress-{}", std::process::id()),
    )
    .unwrap();
    let held = crate::db::test_support::saturate_readers();

    // The UI command: a Tauri command that offloads to the blocking pool.
    let ui = tokio::spawn(async { crate::commands::mesh::list_meshes().await });

    // The HTTP route: the same offload, plus the status mapping.
    let http = tokio::spawn(async {
        let request = crate::http::router::ParsedRequest::test_get("/api/nodes");
        crate::http::routes::nodes::list(&request).await
    });

    // The background worker: a real worker pass, on a real worker thread.
    let worker = {
        let handle = db.handle();
        tokio::task::spawn_blocking(move || {
            // A spawned thread does not inherit the test's thread-local
            // database; it adopts it by handle.
            let _adopted = crate::db::test_support::adopt(&handle);
            crate::services::circuit_triggers::run_interval_pass();
        })
    };

    // The UI command answers with the retryable copy, not a panic.
    let ui = ui.await.expect("the UI command task must not panic");
    let error = ui.expect_err("a saturated pool cannot serve the UI command");
    assert!(
        error.contains(super::READER_POOL_BUSY_MESSAGE),
        "the UI command must report the retryable busy copy, got: {error}"
    );

    // The HTTP route answers `503` — transient, so the client retries.
    let http = http.await.expect("the HTTP route task must not panic");
    assert_eq!(
        http.status, "503 Service Unavailable",
        "a busy database must be retryable at the HTTP boundary"
    );

    // The worker pass survives a failed read: it skips the pass instead of
    // panicking, which in a release build would abort the process.
    worker.await.expect("the worker pass task must not panic");

    // The application is still responsive: with the readers released, the
    // same command serves the read it could not serve before.
    drop(held);
    let meshes = crate::commands::mesh::list_meshes()
        .await
        .expect("the pool must serve reads again once the readers are back");
    assert_eq!(meshes.len(), 1, "the seeded mesh must be visible again");
}

// The write-ahead log is a bounded log (issue #2600)

/// The `-wal` sidecar next to a database file.
fn wal_path(db_path: &std::path::Path) -> std::path::PathBuf {
    let mut name = db_path.as_os_str().to_os_string();
    name.push("-wal");
    std::path::PathBuf::from(name)
}

/// The size of the write-ahead log, or zero when the file does not exist.
fn wal_size(db_path: &std::path::Path) -> u64 {
    std::fs::metadata(wal_path(db_path))
        .map(|meta| meta.len())
        .unwrap_or(0)
}

/// The writer bounds the log it leaves behind (issue #2600).
///
/// SQLite's default `journal_size_limit` is `-1` — no limit — so a single
/// large transaction leaves a write-ahead log as big as everything it
/// touched, and it stays that big until something forces a checkpoint. A hub
/// that swept a multi-gigabyte ledger ended up with a 1.58 GB log that no
/// later activity shrank.
///
/// The limit is set per connection and not persisted in the database file,
/// so this pins the writer's own setting rather than the database's.
#[test]
fn the_writer_bounds_the_write_ahead_log() {
    let dir = tempfile::tempdir().expect("a scratch directory");
    let path = dir.path().join("wal.sqlite");
    let conn = rusqlite::Connection::open(&path).expect("the scratch database");
    super::apply_connection_pragmas(&conn, false).expect("the writer pragmas");

    let limit: i64 = conn
        .query_row("PRAGMA journal_size_limit", [], |row| row.get(0))
        .expect("the writer reads its own limit back");
    assert_eq!(
        limit,
        super::WAL_SIZE_LIMIT_BYTES,
        "the writer must bound the write-ahead log"
    );
}

/// A write larger than the limit leaves a log no larger than the limit, and a
/// checkpoint gives the space back (issue #2600).
///
/// The write is one oversized row rather than many small ones so the test
/// costs one big write instead of a long loop.
///
/// SQLite applies the limit when the *commit that follows a checkpoint*
/// restarts the log, so the test walks that sequence: the oversized write
/// grows the log past the limit, a passive checkpoint — the automatic kind —
/// folds the pages back without shrinking the file, and the write after it
/// restarts the log and truncates it back to the limit. The truncating
/// checkpoint the retention sweep runs is the other half: it gives the space
/// back immediately.
#[test]
fn a_large_write_leaves_a_bounded_log_and_a_checkpoint_truncates_it() {
    let dir = tempfile::tempdir().expect("a scratch directory");
    let path = dir.path().join("wal.sqlite");
    let conn = rusqlite::Connection::open(&path).expect("the scratch database");
    super::apply_connection_pragmas(&conn, false).expect("the writer pragmas");
    conn.execute_batch("CREATE TABLE payloads (data BLOB)")
        .expect("the scratch table");

    // Larger than the limit: the log has to grow past it before a checkpoint
    // can bring it back.
    let oversized = super::WAL_SIZE_LIMIT_BYTES + 4096;
    conn.execute(
        "INSERT INTO payloads (data) VALUES (zeroblob(?1))",
        [oversized],
    )
    .expect("the oversized write");
    assert!(
        wal_size(&path) > super::WAL_SIZE_LIMIT_BYTES as u64,
        "the log grew past the limit, got {} bytes",
        wal_size(&path)
    );

    // A passive checkpoint — the automatic kind — folds the pages back into
    // the database without shrinking the file.
    conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| {
        row.get::<_, i64>(0)
    })
    .expect("the passive checkpoint runs");
    assert!(
        wal_size(&path) > super::WAL_SIZE_LIMIT_BYTES as u64,
        "a passive checkpoint does not shrink the file"
    );

    // The write that follows restarts the log, and its commit truncates the
    // file back to the limit. That is what keeps the log bounded.
    conn.execute("INSERT INTO payloads (data) VALUES (zeroblob(?1))", [4096])
        .expect("the small write");
    assert!(
        wal_size(&path) <= super::WAL_SIZE_LIMIT_BYTES as u64,
        "the log is bounded by the limit, got {} bytes",
        wal_size(&path)
    );

    // The sweep's checkpoint: fold the log back and truncate the file.
    let busy: i64 = conn
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
        .expect("the checkpoint runs");
    assert_eq!(busy, 0, "no other connection holds a read snapshot");
    assert_eq!(
        wal_size(&path),
        0,
        "a truncating checkpoint gives the space back"
    );
}
