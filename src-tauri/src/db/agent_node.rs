//! Agent Node persistence, coordinator node digest rows, and the pending
//! worktree-removal queue.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use rusqlite::{params, Connection};

use crate::models::*;

use super::{read_conn, write_conn, DbError, SqlResult};

/// Preferences are prepared by the caller before acquiring the database writer.
pub fn migrate_launch_selections(
    mappings: &std::collections::HashMap<String, String>,
) -> SqlResult<()> {
    let mut db = write_conn();
    migrate_launch_selections_inner(&mut db, mappings)
}

fn migrate_launch_selections_inner(
    db: &mut Connection,
    mappings: &std::collections::HashMap<String, String>,
) -> SqlResult<()> {
    let tx = db.transaction()?;
    for (old, new) in mappings {
        tx.execute(
            "UPDATE meshes SET default_provider = ?2 WHERE default_provider = ?1",
            params![old, new],
        )?;
        tx.execute(
            "UPDATE meshes SET autopilot_provider = ?2 WHERE autopilot_provider = ?1",
            params![old, new],
        )?;
    }
    // A circuit's graph is not a run context: the rename is a plain JSON
    // rewrite of the row it lives in.
    let graphs = tx
        .prepare("SELECT id, graph_json FROM autopilot_circuits")?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .collect::<SqlResult<Vec<_>>>()?;
    for (id, raw) in graphs {
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if migrate_launch_json(&mut value, mappings) {
            tx.execute(
                "UPDATE autopilot_circuits SET graph_json = ?2 WHERE id = ?1",
                params![id, value.to_string()],
            )?;
        }
    }
    // A run's context is one logical thing: the store owns which half of it
    // lands in the column and which half in the side table, so the rename
    // goes through it and reaches both halves.
    let runs = tx
        .prepare("SELECT id, context_json FROM autopilot_circuit_runs")?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .collect::<SqlResult<Vec<_>>>()?;
    for (id, raw) in runs {
        // The rewrite is the one the graph path uses, so a run's context is
        // renamed the same way a circuit's graph is: nested objects and
        // arrays included.
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if !migrate_launch_json(&mut value, mappings) {
            continue;
        }
        let Ok(original) = serde_json::from_str::<BTreeMap<String, String>>(&raw) else {
            // A payload that is not a flat map has no logical context: the
            // seam stores such a payload as it stands, so the rename lands
            // in the column and the stored half is left alone.
            let replacement =
                crate::db::circuit::context_store::ContextReplacement::whole(value.to_string());
            let applied =
                crate::db::circuit::context_store::apply_replacement(&tx, id, &replacement)?;
            tx.execute(
                "UPDATE autopilot_circuit_runs SET context_json = ?2 WHERE id = ?1",
                params![id, applied.column_json()],
            )?;
            continue;
        };
        let rewritten: BTreeMap<String, String> = serde_json::from_str(&value.to_string())
            .expect("the rewrite keeps the payload's shape");
        // The renamed values, as the column holds them: the provider a
        // context names is a short value, so it lives there.
        let mut renamed = BTreeMap::new();
        for (key, next) in &rewritten {
            if original.get(key) != Some(next) {
                renamed.insert(key.clone(), next.clone());
            }
        }
        if renamed.is_empty() {
            continue;
        }
        // The run's whole context, both halves, with the renamed values on
        // top.
        let Ok(logical) = crate::db::circuit::context_store::load_logical(&tx, id) else {
            continue;
        };
        let mut values = logical.values().clone();
        values.extend(renamed);
        let replacement =
            crate::db::circuit::context_store::ContextReplacement::with_values(values);
        let applied = crate::db::circuit::context_store::apply_replacement(&tx, id, &replacement)?;
        tx.execute(
            "UPDATE autopilot_circuit_runs SET context_json = ?2 WHERE id = ?1",
            params![id, applied.column_json()],
        )?;
    }
    tx.commit()
}

fn migrate_launch_json(
    value: &mut serde_json::Value,
    mappings: &std::collections::HashMap<String, String>,
) -> bool {
    let mut changed = false;
    match value {
        serde_json::Value::Object(fields) => {
            for (key, value) in fields {
                if key == "provider" || key.ends_with(".provider") {
                    if let Some(next) = value.as_str().and_then(|old| mappings.get(old)) {
                        *value = serde_json::Value::String(next.clone());
                        changed = true;
                    }
                } else {
                    changed |= migrate_launch_json(value, mappings);
                }
            }
        }
        serde_json::Value::Array(values) => {
            for value in values {
                changed |= migrate_launch_json(value, mappings);
            }
        }
        _ => (),
    }
    changed
}

#[cfg(test)]
mod launch_migration_tests {
    use super::*;

    #[test]
    fn migration_preserves_authored_ids_json_and_history_and_is_repeatable() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&db).unwrap();
        db.execute("INSERT INTO meshes(name,path,default_provider,autopilot_provider) VALUES ('Launch test','/launch-test','claude:minimax','personal')", []).unwrap();
        db.execute("INSERT INTO autopilot_circuits(mesh_id,name,graph_json) VALUES (1,'Review',?1)",
            [r#"{"nodes":[{"provider":"claude:minimax","prompt":"claude:minimax"},{"provider":"personal"}]}"#]).unwrap();
        db.execute("INSERT INTO autopilot_circuits(mesh_id,name,graph_json) VALUES (1,'Malformed','{invalid')", []).unwrap();
        db.execute("INSERT INTO autopilot_circuit_runs(circuit_id,mesh_id,context_json) VALUES (1,1,?1)",
            [r#"{"source.provider":"claude:minimax","review.provider":"personal","prompt":"claude:minimax"}"#]).unwrap();
        let history = r#"{"id":"historical","name":"Saved recipe","spawn_option_id":"claude:minimax","model":"old-model","effort":null,"extra_args":null}"#;
        db.execute("INSERT INTO agent_nodes(mesh_id,name,path,provider,spawn_configuration) VALUES (1,'Historical','/launch-test','claude:minimax',?1)", [history]).unwrap();
        let mappings = std::collections::HashMap::from([(
            "claude:minimax".into(),
            "launch/claude:minimax".into(),
        )]);
        for _ in 0..2 {
            migrate_launch_selections_inner(&mut db, &mappings).unwrap();
        }
        let selection: (String, String) = db
            .query_row(
                "SELECT default_provider,autopilot_provider FROM meshes",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            selection,
            ("launch/claude:minimax".into(), "personal".into())
        );
        let raw: String = db
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE name='Review'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["nodes"][0]["provider"], "launch/claude:minimax");
        assert_eq!(value["nodes"][0]["prompt"], "claude:minimax");
        assert_eq!(value["nodes"][1]["provider"], "personal");
        let raw: String = db
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE name='Malformed'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(raw, "{invalid");
        let raw: String = db
            .query_row("SELECT context_json FROM autopilot_circuit_runs", [], |r| {
                r.get(0)
            })
            .unwrap();
        let context: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(context["source.provider"], "launch/claude:minimax");
        assert_eq!(context["review.provider"], "personal");
        assert_eq!(context["prompt"], "claude:minimax");
        let node: (String, String) = db
            .query_row(
                "SELECT provider,spawn_configuration FROM agent_nodes",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(node, ("claude:minimax".into(), history.into()));
    }
}

const AGENT_NODE_COLUMNS: &str =
    "id, mesh_id, name, path, branch, env, provider, status, cli_session_id, worktree_name, created_at, source_issue, use_worktree, is_pinned, position, source_pr, head_repo_owner, head_repo_clone_url, source_pr_pinned_sha, signal_health, worktree_path, spawn_configuration, lifecycle_snapshot, status_changed_at, project_scope";

#[cfg(test)]
mod lifecycle_snapshot_tests {
    use super::*;
    use crate::agent::session_lifecycle::{
        HookSignalDetail, LifecycleChangedPayload, LifecycleKind, SignalHealth,
    };

    #[test]
    fn missing_agent_lifecycle_fails_closed_as_unavailable_lifecycle_evidence() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();

        let blocker = circuit_lifecycle_blocker_inner(&conn, 404).unwrap();
        assert_eq!(
            blocker,
            Some(crate::circuit::observation::CircuitObservationBlocker::LifecycleEvidenceUnavailable)
        );
        assert_eq!(
            blocker.unwrap().message(),
            "The agent's lifecycle evidence is unavailable or inconsistent, so Buildmesh cannot verify this step. Inspect or repair the agent record and lifecycle report; if the record was removed, pause or cancel the Circuit before recording completion."
        );
    }

    #[test]
    fn unreadable_agent_lifecycle_fails_closed_as_unavailable_lifecycle_evidence() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_nodes (id,mesh_id,name,path,status,lifecycle_snapshot)
             VALUES (1,1,'node','C:/mesh','running','{unreadable')",
            [],
        )
        .unwrap();

        assert_eq!(
            circuit_lifecycle_blocker_inner(&conn, 1).unwrap(),
            Some(crate::circuit::observation::CircuitObservationBlocker::LifecycleEvidenceUnavailable)
        );
    }

    #[test]
    fn observation_round_trips_and_process_transition_invalidates_it() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO agent_nodes (id,mesh_id,name,path,status) VALUES (1,1,'node','C:/mesh','running')", []).unwrap();
        let detail = HookSignalDetail {
            provider_event: Some("Stop".into()),
            ..Default::default()
        };
        let mut payload = LifecycleChangedPayload::new(
            1,
            LifecycleKind::BackgroundRunning,
            SessionStatus::Running,
            &detail,
            "waiting for child agents",
        );
        assert!(commit_agent_lifecycle_inner(&conn, &mut payload, &[SessionStatus::Lost]).unwrap());
        let node = get_agent_node_by_id_inner(&conn, 1).unwrap();
        assert_eq!(node.signal_health, Some(SignalHealth::Ok));
        let snapshot = node.lifecycle.unwrap();
        assert_eq!(snapshot.kind, LifecycleKind::BackgroundRunning);
        assert_eq!(snapshot.timestamp, payload.timestamp);
        assert_eq!(
            snapshot.message.as_deref(),
            Some("waiting for child agents")
        );
        // Exercise the joined coordinator projection too: adding snapshot columns
        // must not silently shift the mesh name or activity timestamp.
        let rows = list_coordinator_node_rows_inner(&conn).unwrap();
        assert_eq!(rows[0].1, "mesh");
        update_agent_node_status_inner(&conn, 1, SessionStatus::Lost).unwrap();
        assert!(get_agent_node_by_id_inner(&conn, 1)
            .unwrap()
            .lifecycle
            .is_none());
        assert!(
            !commit_agent_lifecycle_inner(&conn, &mut payload, &[SessionStatus::Lost]).unwrap()
        );
        assert_eq!(
            get_agent_node_by_id_inner(&conn, 1).unwrap().status,
            SessionStatus::Lost
        );
        assert_eq!(
            circuit_lifecycle_blocker_inner(&conn, 1).unwrap(),
            Some(crate::circuit::observation::CircuitObservationBlocker::KnownWorkOutstanding),
            "a process status write invalidates positive projection evidence, not the last harness veto"
        );
    }

    #[test]
    fn process_status_write_does_not_release_a_harness_request_veto() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO agent_nodes (id,mesh_id,name,path,status) VALUES (1,1,'node','C:/mesh','awaiting_input')", []).unwrap();
        let mut request = LifecycleChangedPayload::new(
            1,
            LifecycleKind::QuestionRequested,
            SessionStatus::AwaitingInput,
            &HookSignalDetail::default(),
            "approve the requested action",
        );
        assert!(commit_agent_lifecycle_inner(&conn, &mut request, &[]).unwrap());
        assert_eq!(
            circuit_lifecycle_blocker_inner(&conn, 1).unwrap(),
            Some(crate::circuit::observation::CircuitObservationBlocker::HumanResponseRequired)
        );

        update_agent_node_status_inner(&conn, 1, SessionStatus::AwaitingInput).unwrap();

        assert!(
            get_agent_node_by_id_inner(&conn, 1)
                .unwrap()
                .lifecycle
                .is_none(),
            "the status projection should still reject a stale positive snapshot"
        );
        assert_eq!(
            circuit_lifecycle_blocker_inner(&conn, 1).unwrap(),
            Some(crate::circuit::observation::CircuitObservationBlocker::HumanResponseRequired),
            "a same-status process write must not release a pending harness request"
        );

        let mut process_idle = LifecycleChangedPayload::new(
            1,
            LifecycleKind::ProcessIdle,
            SessionStatus::Idle,
            &HookSignalDetail::default(),
            "the local process is idle",
        );
        assert!(commit_agent_lifecycle_inner(&conn, &mut process_idle, &[]).unwrap());
        assert_eq!(
            circuit_lifecycle_blocker_inner(&conn, 1).unwrap(),
            Some(crate::circuit::observation::CircuitObservationBlocker::HumanResponseRequired),
            "a process lifecycle projection must not release a harness request"
        );

        let mut resumed = LifecycleChangedPayload::new(
            1,
            LifecycleKind::WorkResumed,
            SessionStatus::Running,
            &HookSignalDetail::default(),
            "operator answered the request",
        );
        assert!(commit_agent_lifecycle_inner(&conn, &mut resumed, &[]).unwrap());
        assert_eq!(circuit_lifecycle_blocker_inner(&conn, 1).unwrap(), None);
    }

    #[test]
    fn local_process_observation_preserves_unavailable_delivery_health() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_nodes (id,mesh_id,name,path,status,signal_health)
            VALUES (1,1,'node','C:/mesh','running','unavailable')",
            [],
        )
        .unwrap();
        for (kind, status) in [
            (LifecycleKind::WorkResumed, SessionStatus::Running),
            (LifecycleKind::SessionExited, SessionStatus::Idle),
            (LifecycleKind::TurnCompleted, SessionStatus::Completed),
        ] {
            let mut payload = LifecycleChangedPayload::new(
                1,
                kind,
                status,
                &HookSignalDetail::default(),
                "local event",
            );
            assert!(commit_agent_lifecycle_inner(&conn, &mut payload, &[]).unwrap());
            assert_eq!(payload.signal_health, SignalHealth::Unavailable);
            let node = get_agent_node_by_id_inner(&conn, 1).unwrap();
            assert_eq!(node.signal_health, Some(SignalHealth::Unavailable));
            assert_eq!(node.lifecycle.unwrap().kind, kind);
        }
    }

    /// A process transition carries no harness evidence, so it must never
    /// manufacture a durable `unverified`. It used to: the snapshot normaliser
    /// substituted `Unverified` for an unknown column, that synthesised value
    /// then looked harness-reported, and the CAS persisted it — pinning a
    /// status warning on a node that had never been provisioned.
    #[test]
    fn local_process_observation_does_not_manufacture_unverified_health() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO agent_nodes (id,mesh_id,name,path,status) VALUES (1,1,'node','C:/mesh','running')", []).unwrap();

        let mut payload = LifecycleChangedPayload::new(
            1,
            LifecycleKind::ProcessIdle,
            SessionStatus::Idle,
            &HookSignalDetail::default(),
            "no live agent process",
        );
        assert!(commit_agent_lifecycle_inner(&conn, &mut payload, &[]).unwrap());

        // The snapshot still reports the honest "nothing observed yet"…
        assert_eq!(payload.signal_health, SignalHealth::Unverified);
        // …but an unprovisioned node keeps an unknown health, not a sticky warning.
        assert_eq!(
            get_agent_node_by_id_inner(&conn, 1).unwrap().signal_health,
            None
        );
    }

    /// The early-exit promotion is one write: `running` plus the snapshot the
    /// clients receive. A row that has left `spawning` is not rewritten, and
    /// the health column is not repaired to `ok`.
    #[test]
    fn spawn_promotion_stores_running_and_keeps_the_health_column() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_nodes (id,mesh_id,name,path,status,signal_health)
            VALUES (1,1,'node','C:/mesh','spawning','unverified')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_nodes (id,mesh_id,name,path,status)
            VALUES (2,1,'other','C:/mesh','error')",
            [],
        )
        .unwrap();

        let mut payload = LifecycleChangedPayload::new(
            1,
            LifecycleKind::ProcessRunning,
            SessionStatus::Running,
            &HookSignalDetail::default(),
            "agent process is running",
        );
        assert!(commit_spawn_promotion_inner(&conn, &mut payload).unwrap());
        assert_eq!(payload.signal_health, SignalHealth::Unverified);
        assert!(payload.provider_event.is_none());
        let node = get_agent_node_by_id_inner(&conn, 1).unwrap();
        assert_eq!(node.status, SessionStatus::Running);
        assert_eq!(node.signal_health, Some(SignalHealth::Unverified));
        let snapshot = node
            .lifecycle
            .expect("the promotion snapshot must round-trip");
        assert_eq!(snapshot.kind, LifecycleKind::ProcessRunning);
        assert_eq!(snapshot.status, SessionStatus::Running);
        assert_eq!(snapshot.timestamp, payload.timestamp);
        assert_eq!(snapshot.signal_health, SignalHealth::Unverified);

        let mut again = LifecycleChangedPayload::new(
            1,
            LifecycleKind::ProcessRunning,
            SessionStatus::Running,
            &HookSignalDetail::default(),
            "again",
        );
        assert!(
            !commit_spawn_promotion_inner(&conn, &mut again).unwrap(),
            "a running row is no longer spawning"
        );

        let mut errored = LifecycleChangedPayload::new(
            2,
            LifecycleKind::ProcessRunning,
            SessionStatus::Running,
            &HookSignalDetail::default(),
            "must not revive",
        );
        assert!(!commit_spawn_promotion_inner(&conn, &mut errored).unwrap());
        assert_eq!(
            get_agent_node_by_id_inner(&conn, 2).unwrap().status,
            SessionStatus::Error
        );

        conn.execute(
            "INSERT INTO agent_nodes (id,mesh_id,name,path,status)
            VALUES (3,1,'requesting','C:/mesh','spawning')",
            [],
        )
        .unwrap();
        let request = LifecycleChangedPayload::new(
            3,
            LifecycleKind::QuestionRequested,
            SessionStatus::AwaitingInput,
            &HookSignalDetail::default(),
            "approval is still pending",
        );
        let request_json = serde_json::to_string(&request).unwrap();
        conn.execute(
            "UPDATE agent_nodes SET lifecycle_snapshot=?1 WHERE id=3",
            [request_json],
        )
        .unwrap();
        let mut promotion = LifecycleChangedPayload::new(
            3,
            LifecycleKind::ProcessRunning,
            SessionStatus::Running,
            &HookSignalDetail::default(),
            "process survived spawn",
        );
        assert!(commit_spawn_promotion_inner(&conn, &mut promotion).unwrap());
        assert_eq!(
            circuit_lifecycle_blocker_inner(&conn, 3).unwrap(),
            Some(crate::circuit::observation::CircuitObservationBlocker::HumanResponseRequired),
            "spawn reconciliation must not replace a pending harness request"
        );
    }

    /// An uninterpretable callback (a garbage body reaches the route with no
    /// provider event but an explicit `Degraded` health) is real harness
    /// evidence and must still reach the column — the guard added for the case
    /// above cannot swallow it.
    #[test]
    fn uninterpretable_callback_still_records_degraded_health() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO agent_nodes (id,mesh_id,name,path,status) VALUES (1,1,'node','C:/mesh','running')", []).unwrap();

        let detail = HookSignalDetail {
            signal_health: SignalHealth::Degraded,
            ..Default::default()
        };
        let mut payload = LifecycleChangedPayload::new(
            1,
            LifecycleKind::ProcessIdle,
            SessionStatus::Idle,
            &detail,
            "unparseable hook payload",
        );
        assert!(commit_agent_lifecycle_inner(&conn, &mut payload, &[]).unwrap());
        assert_eq!(
            get_agent_node_by_id_inner(&conn, 1).unwrap().signal_health,
            Some(SignalHealth::Degraded)
        );
    }

    /// Re-provisioning a resumed session is an expectation, not evidence. It may
    /// replace another expectation — an unknown health, or the `unavailable` a
    /// *failed* previous install recorded — but never a health the node earned
    /// from an accepted observation.
    #[test]
    fn provisioning_never_downgrades_proven_delivery_health() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO agent_nodes (id,mesh_id,name,path,status) VALUES (1,1,'node','C:/mesh','running')", []).unwrap();
        let health = |conn: &Connection| get_agent_node_by_id_inner(conn, 1).unwrap().signal_health;

        // An unproven node adopts the expectation…
        assert!(mark_agent_node_signal_unverified_inner(&conn, 1).unwrap());
        assert_eq!(health(&conn), Some(SignalHealth::Unverified));
        // …and re-provisioning an already-unproven node is a harmless no-op.
        assert!(!mark_agent_node_signal_unverified_inner(&conn, 1).unwrap());

        // A successful install supersedes a failed one: otherwise a node whose
        // hooks once failed to install would keep warning forever.
        update_agent_node_signal_health_inner(&conn, 1, Some(SignalHealth::Unavailable)).unwrap();
        assert!(mark_agent_node_signal_unverified_inner(&conn, 1).unwrap());
        assert_eq!(health(&conn), Some(SignalHealth::Unverified));

        // `ok` and `degraded` both mean a callback actually arrived — evidence.
        for proven in [SignalHealth::Ok, SignalHealth::Degraded] {
            update_agent_node_signal_health_inner(&conn, 1, Some(proven)).unwrap();
            assert!(
                !mark_agent_node_signal_unverified_inner(&conn, 1).unwrap(),
                "{proven:?} delivery evidence must survive re-provisioning"
            );
            assert_eq!(health(&conn), Some(proven));
        }
    }
}

fn map_agent_node_row(row: &rusqlite::Row) -> rusqlite::Result<AgentNode> {
    let project_scope: Option<String> = row.get(24)?;
    if let Some(scope) = project_scope.as_deref() {
        crate::env::validate_project_scope(scope).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                24,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, error)),
            )
        })?;
    }
    Ok(AgentNode {
        id: row.get(0)?,
        mesh_id: row.get(1)?,
        name: row.get(2)?,
        path: row.get(3)?,
        branch: row.get(4)?,
        env: EnvType::from_db_str(&row.get::<_, String>(5)?),
        // Stored verbatim (issue #535): the harness/profile id round-trips as
        // an opaque String; resolution to a concrete executor happens at the
        // spawn seam via `preferences::resolve_harness_provider`.
        provider: row.get::<_, String>(6)?,
        launch_configuration: row
            .get::<_, Option<String>>(21)?
            .map(|raw| {
                serde_json::from_str(&raw).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        21,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })
            })
            .transpose()?,
        status: SessionStatus::from_db_str(&row.get::<_, String>(7)?),
        lifecycle: row
            .get::<_, Option<String>>(22)?
            .and_then(|raw| {
                serde_json::from_str::<crate::agent::session_lifecycle::LifecycleChangedPayload>(
                    &raw,
                )
                .ok()
            })
            .filter(|snapshot| {
                row.get::<_, Option<String>>(23).ok().flatten().as_deref()
                    == Some(snapshot.timestamp.as_str())
                    && row.get::<_, String>(7).ok().as_deref() == Some(snapshot.status.to_db_str())
            }),
        cli_session_id: row.get(8)?,
        worktree_name: row.get(9)?,
        project_scope,
        use_worktree: row.get::<_, i32>(12)? != 0,
        // is_pinned is at index 13 (wayfinder #982 / ticket #984). Same
        // NOT NULL + DEFAULT 0 storage as `use_worktree` — a pre-v29 row
        // reads back as `false` via the ALTER-added default, and the
        // coordinator digest / list path branches on this to render the
        // Pinned Grid view (ticket #986).
        is_pinned: row.get::<_, i32>(13)? != 0,
        source_issue: row.get(11)?,
        position: row.get(14)?,
        // source_pr is at index 15. Read as Option: the safety net adds the
        // column nullable for pre-v15 DBs, and rusqlite's typed read errors
        // the row on NULL otherwise. (v16 added head_repo_owner +
        // head_repo_clone_url at 16/17, source_pr_pinned_sha at 18 — see
        // AGENT_NODE_COLUMNS.)
        source_pr: row.get(15)?,
        head_repo_owner: row.get(16)?,
        head_repo_clone_url: row.get(17)?,
        // source_pr_pinned_sha is at index 18 (issue #444). Same nullable
        // pattern as `source_pr`: a pre-v16 row that didn't store a SHA
        // reads back as `None`, and the drift-check path treats `None` as
        // "skip the comparison" rather than failing.
        source_pr_pinned_sha: row.get(18)?,
        // signal_health is at index 19 (issue #1364). Nullable TEXT — NULL
        // means "no provisioning outcome / no callback yet"; the typed read
        // maps unknown strings to `None` so a stale value never panics.
        signal_health: row
            .get::<_, Option<String>>(19)?
            .and_then(|s| crate::agent::session_lifecycle::SignalHealth::from_db_str(&s)),
        // worktree_path is at index 20 (issue #1519). Nullable TEXT — NULL
        // means legacy `<mesh>/.claude/worktrees/<name>` fallback
        // (pre-#1519 rows + Root Nodes). Empty string degrades to `None`
        // so a hand-edited blank doesn't resolve to a bare empty dir.
        worktree_path: row.get::<_, Option<String>>(20)?.and_then(|s| {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }),
        // `created_at` is written by the column DEFAULT
        // (`datetime('now')` → `YYYY-MM-DD HH:MM:SS`), not by Rust, so it is
        // the SQLite text form rather than RFC 3339. Parsing it with
        // `parse_from_rfc3339` alone failed on every such row and fell through
        // to `Utc::now()`, which made every Agent History card read "just now"
        // regardless of its real age. `parse_db_timestamp` accepts both forms.
        created_at: parse_db_timestamp(&row.get::<_, String>(10)?),
    })
}

/// Parse a timestamp column that may be either RFC3339 (what Rust writes, e.g.
/// `update_agent_node_status`) or SQLite's `datetime('now')` form
/// (`YYYY-MM-DD HH:MM:SS`, what a column DEFAULT or backfill writes). Falls back
/// to "now" on an unparseable value so a malformed row degrades to a fresh
/// timestamp rather than erroring the whole query.
fn parse_db_timestamp(s: &str) -> chrono::DateTime<chrono::Utc> {
    use chrono::TimeZone;
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return dt.with_timezone(&chrono::Utc);
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
        return chrono::Utc.from_utc_datetime(&naive);
    }
    chrono::Utc::now()
}

/// Coordinator read API (ADR-0008): every non-archived Agent Node across all
/// Meshes, joined with its Mesh name and `status_changed_at`, in the same
/// order the grid renders. The two extra fields aren't on `AgentNode`, so we
/// return them alongside it; `coordinator::node_digest::spine` turns each tuple
/// into a Node Digest. Spine-only — no transcript enrichment in this slice.
pub fn list_coordinator_node_rows(
) -> SqlResult<Vec<(AgentNode, String, chrono::DateTime<chrono::Utc>)>> {
    let db = read_conn()?;
    list_coordinator_node_rows_inner(&db)
}

pub fn list_coordinator_node_rows_inner(
    conn: &Connection,
) -> SqlResult<Vec<(AgentNode, String, chrono::DateTime<chrono::Utc>)>> {
    // Qualify AGENT_NODE_COLUMNS with the `a.` alias (derived, never drifts)
    // so the join with `meshes` has no ambiguous `name`/`created_at`/`position`.
    let qualified: String = AGENT_NODE_COLUMNS
        .split(", ")
        .map(|c| format!("a.{}", c))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT {qualified}, m.name \
         FROM agent_nodes a JOIN meshes m ON a.mesh_id = m.id \
         WHERE a.status != 'archived' \
         ORDER BY a.mesh_id ASC, a.position ASC, a.created_at ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |row| {
        // `AGENT_NODE_COLUMNS` occupies indices 0..23, including the
        // lifecycle snapshot at 22 and status_changed_at at 23. The joined
        // mesh name follows at index 24. Keep this projection derived from
        // the shared column list so schema additions cannot duplicate or
        // shift the coordinator-only fields.
        let node = map_agent_node_row(row)?;
        let mesh_name: String = row.get(25)?;
        // Read as Option: a DB migrated from a pre-v14 schema added the column
        // nullable, so any row inserted before `create_agent_node` started
        // stamping it (or via some other path) can be NULL. A non-Option read
        // would make rusqlite error the whole query on a single NULL row,
        // blanking the endpoint. Fall back to the node's creation time.
        let status_changed_at: Option<String> = row.get(23)?;
        let status_changed_at = status_changed_at
            .map(|s| parse_db_timestamp(&s))
            .unwrap_or(node.created_at);
        Ok((node, mesh_name, status_changed_at))
    })?;
    rows.collect()
}

pub(crate) fn get_agent_node_by_id_inner(conn: &Connection, id: i64) -> SqlResult<AgentNode> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {} FROM agent_nodes WHERE id = ?1",
        AGENT_NODE_COLUMNS
    ))?;
    stmt.query_row(params![id], map_agent_node_row)
}

pub fn save_project_scope(id: i64, scope: &str) -> SqlResult<()> {
    crate::env::validate_project_scope(scope).map_err(|error| {
        rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            error,
        )))
    })?;
    let conn = write_conn();
    conn.execute(
        "UPDATE agent_nodes SET project_scope = ?1 WHERE id = ?2 AND project_scope IS NULL",
        params![scope, id],
    )?;
    Ok(())
}

/// Read lifecycle evidence used as a Circuit veto independently from the
/// freshness-filtered status projection. Process-only status writes do not
/// supersede what the harness last reported; only a later lifecycle payload
/// can do that.
fn lifecycle_snapshot_json_inner(conn: &Connection, id: i64) -> SqlResult<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(conn
        .query_row(
            "SELECT lifecycle_snapshot FROM agent_nodes WHERE id=?1",
            [id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

fn blocker_from_snapshot(
    snapshot: Option<String>,
) -> Option<crate::circuit::observation::CircuitObservationBlocker> {
    let snapshot = snapshot?;
    let lifecycle = match serde_json::from_str::<
        crate::agent::session_lifecycle::LifecycleChangedPayload,
    >(&snapshot)
    {
        Ok(lifecycle) => lifecycle,
        Err(_) => {
            return Some(
                crate::circuit::observation::CircuitObservationBlocker::LifecycleEvidenceUnavailable,
            );
        }
    };
    crate::circuit::report_admission::lifecycle_blocker(Some(&lifecycle))
}

pub(crate) fn circuit_lifecycle_blocker_inner(
    conn: &Connection,
    id: i64,
) -> SqlResult<Option<crate::circuit::observation::CircuitObservationBlocker>> {
    use rusqlite::OptionalExtension;
    let Some(snapshot) = conn
        .query_row(
            "SELECT lifecycle_snapshot FROM agent_nodes WHERE id=?1",
            [id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
    else {
        return Ok(Some(
            crate::circuit::observation::CircuitObservationBlocker::LifecycleEvidenceUnavailable,
        ));
    };
    Ok(blocker_from_snapshot(snapshot))
}

/// Ids per `IN (...)` lookup. Each statement stays well under SQLite's
/// bound-variable limit, and a primary-key `IN` list is a search per id.
const AGENT_ID_LOOKUP_CHUNK: usize = 500;

/// The lifecycle-snapshot lookup the evidence read runs for many agents at once.
pub(crate) fn lifecycle_snapshot_in_sql(count: usize) -> String {
    let placeholders = std::iter::repeat_n("?", count)
        .collect::<Vec<_>>()
        .join(",");
    format!("SELECT id, lifecycle_snapshot FROM agent_nodes WHERE id IN ({placeholders})")
}

/// The narrow agent lookup the evidence coverage rows need: environment and
/// the columns [`crate::circuit::strategy::selector_for_launch`] reads.
pub(crate) fn agent_launch_in_sql(count: usize) -> String {
    let placeholders = std::iter::repeat_n("?", count)
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "SELECT id, env, provider, spawn_configuration FROM agent_nodes WHERE id IN ({placeholders})"
    )
}

/// One lifecycle veto per agent id.
///
/// A missing id is `Some(LifecycleEvidenceUnavailable)`, the same answer as
/// [`circuit_lifecycle_blocker_inner`]. A present row with no snapshot is
/// `None`. Empty input issues no query.
pub(crate) fn circuit_lifecycle_blockers_inner(
    conn: &Connection,
    ids: &[i64],
) -> SqlResult<BTreeMap<i64, Option<crate::circuit::observation::CircuitObservationBlocker>>> {
    let mut unique = ids.to_vec();
    unique.sort_unstable();
    unique.dedup();
    let mut found = BTreeMap::new();
    for chunk in unique.chunks(AGENT_ID_LOOKUP_CHUNK) {
        let sql = lifecycle_snapshot_in_sql(chunk.len());
        let mut statement = conn.prepare(&sql)?;
        let rows = statement.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
        })?;
        for row in rows {
            let (id, snapshot) = row?;
            found.insert(id, blocker_from_snapshot(snapshot));
        }
    }
    let mut blockers = BTreeMap::new();
    for id in ids {
        blockers.insert(
            *id,
            found.get(id).cloned().unwrap_or(Some(
                crate::circuit::observation::CircuitObservationBlocker::LifecycleEvidenceUnavailable,
            )),
        );
    }
    Ok(blockers)
}

/// What an evidence coverage row needs from an agent, without the rest of the row.
pub(crate) struct AgentCoverageIdentity {
    pub env: EnvType,
    pub selector: crate::circuit::strategy::HarnessSelector,
}

/// Environment and harness selector for many agents, one primary-key search
/// per id. Ids with no row are absent. Empty input issues no query.
pub(crate) fn agent_coverage_identities_inner(
    conn: &Connection,
    ids: &[i64],
) -> SqlResult<BTreeMap<i64, AgentCoverageIdentity>> {
    let mut unique = ids.to_vec();
    unique.sort_unstable();
    unique.dedup();
    let mut identities = BTreeMap::new();
    for chunk in unique.chunks(AGENT_ID_LOOKUP_CHUNK) {
        let sql = agent_launch_in_sql(chunk.len());
        let mut statement = conn.prepare(&sql)?;
        let rows = statement.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
            let id: i64 = row.get(0)?;
            let env = EnvType::from_db_str(&row.get::<_, String>(1)?);
            let provider: String = row.get(2)?;
            let launch = parse_spawn_configuration(row.get(3)?)?;
            let selector =
                crate::circuit::strategy::selector_for_launch(&provider, launch.as_ref());
            Ok((id, AgentCoverageIdentity { env, selector }))
        })?;
        for row in rows {
            let (id, identity) = row?;
            identities.insert(id, identity);
        }
    }
    Ok(identities)
}

fn parse_spawn_configuration(
    raw: Option<String>,
) -> rusqlite::Result<Option<crate::preferences::spawn_configurations::SpawnConfiguration>> {
    raw.map(|raw| {
        serde_json::from_str(&raw).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                3,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })
    })
    .transpose()
}

/// Public read seam for report admission. The transaction commit repeats this
/// check under its writer connection before persisting a classification.
pub(crate) fn circuit_lifecycle_blocker(
    id: i64,
) -> SqlResult<Option<crate::circuit::observation::CircuitObservationBlocker>> {
    let conn = read_conn()?;
    circuit_lifecycle_blocker_inner(&conn, id)
}
// --- Agent Node operations ---

/// One `agent_nodes` INSERT, bundled into a single value (issue #2449).
///
/// The fields mirror the INSERT's parameter list, in the same order, so the
/// statement below still reads as the same list of columns. `env` is the
/// *resolved* spawn environment: callers that have not run
/// [`resolve_spawn_env`] pass the environment they want directly.
///
/// `spawn_configuration` is the already-serialised launch-configuration
/// snapshot, so the two public `*_configured` entry points keep serialising
/// [`crate::preferences::spawn_configurations::SpawnConfiguration`]
/// themselves — before they take the writer lock — and put the JSON string in
/// here. Callers of those two entry points leave the field `None`; they
/// overwrite it with the serialised argument.
pub struct NewAgentNode<'a> {
    pub mesh_id: i64,
    pub name: &'a str,
    pub path: &'a str,
    pub branch: &'a str,
    pub env: EnvType,
    pub provider: &'a str,
    pub worktree_name: Option<&'a str>,
    pub source_issue: Option<i64>,
    pub source_pr: Option<i64>,
    pub source_pr_pinned_sha: Option<&'a str>,
    pub use_worktree: bool,
    pub head_repo_owner: Option<&'a str>,
    pub head_repo_clone_url: Option<&'a str>,
    pub worktree_path: Option<&'a str>,
    /// The immutable spawn-configuration snapshot as stored JSON, or `None`
    /// for a node created without one.
    pub spawn_configuration: Option<&'a str>,
}

pub fn create_agent_node(node: NewAgentNode<'_>) -> SqlResult<AgentNode> {
    create_agent_node_configured(node, None)
}

/// [`create_agent_node`] against an explicit store.
///
/// The caller owns the store, so the harness runtime this node resolves comes
/// from *that* store's stored harness profiles (issue #1482).
#[cfg(test)]
// allow-test-in-production: the store-scoped twin of `create_agent_node`, reached
// from the sibling suite that owns a store.
pub fn create_agent_node_from(
    store: &crate::preferences::PreferencesStore,
    node: NewAgentNode<'_>,
) -> SqlResult<AgentNode> {
    create_agent_node_configured_from(store, node, None)
}

pub fn create_agent_node_configured(
    node: NewAgentNode<'_>,
    configuration: Option<&crate::preferences::spawn_configurations::SpawnConfiguration>,
) -> SqlResult<AgentNode> {
    let env = resolve_spawn_env(
        node.provider,
        node.worktree_path,
        node.use_worktree,
        node.env,
    );
    create_agent_node_configured_with_env(node, configuration, env, false)
}

pub(crate) fn create_agent_node_configured_for_spawn(
    node: NewAgentNode<'_>,
    configuration: Option<&crate::preferences::spawn_configurations::SpawnConfiguration>,
) -> SqlResult<AgentNode> {
    let env = resolve_spawn_env(
        node.provider,
        node.worktree_path,
        node.use_worktree,
        node.env,
    );
    create_agent_node_configured_with_env(node, configuration, env, true)
}

/// [`create_agent_node_configured`] against an explicit store.
///
/// The caller owns the store, so the harness runtime this node resolves comes
/// from *that* store's stored harness profiles (issue #1482).
#[cfg(test)]
// allow-test-in-production: the store-scoped twin of `create_agent_node_configured`,
// reached from the sibling suite that owns a store.
pub fn create_agent_node_configured_from(
    store: &crate::preferences::PreferencesStore,
    node: NewAgentNode<'_>,
    configuration: Option<&crate::preferences::spawn_configurations::SpawnConfiguration>,
) -> SqlResult<AgentNode> {
    let env = resolve_spawn_env_from(
        store,
        node.provider,
        node.worktree_path,
        node.use_worktree,
        node.env,
    );
    create_agent_node_configured_with_env(node, configuration, env, false)
}

/// The insert itself, with the spawn environment already resolved.
fn create_agent_node_configured_with_env(
    node: NewAgentNode<'_>,
    configuration: Option<&crate::preferences::spawn_configurations::SpawnConfiguration>,
    env: EnvType,
    reserve_worktree_identity: bool,
) -> SqlResult<AgentNode> {
    let snapshot = configuration
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let node = NewAgentNode {
        env,
        spawn_configuration: snapshot.as_deref(),
        ..node
    };
    let mut db = write_conn();
    let tx = db.transaction()?;
    let node = if reserve_worktree_identity {
        create_agent_node_configured_inner_with_policy(&tx, node, true)?
    } else {
        create_agent_node_configured_inner(&tx, node)?
    };
    tx.commit()?;
    Ok(node)
}

/// The client-supplied retry identity for one submitted idea (issue #2331).
///
/// `key` is generated once by the client and reused for every retry of the
/// same submission; `fingerprint` is the SHA-256 of the *normalized* request,
/// so the same key with different content is rejected instead of silently
/// replaying the first idea's node.
#[derive(Debug, Clone)]
pub struct CreateOperationBinding {
    pub key: String,
    pub fingerprint: String,
}

/// The outcome of [`create_agent_node_with_operation`].
///
/// Deliberately not `PartialEq`: the interesting comparison in tests is the
/// node *id* (a retry must resolve to the recorded node, not a fresh row), and
/// deriving equality on the whole `AgentNode` would invite a tautological
/// assertion instead.
#[derive(Debug, Clone)]
pub enum CreateAgentNodeOutcome {
    /// This call inserted the node and bound the key to it.
    Created(AgentNode),
    /// The key was already bound to this node id with the same fingerprint.
    /// The node row is returned as it stands; no second row was inserted.
    Replayed(AgentNode),
}

/// Create a node and bind a remote operation key to it in one transaction
/// (issue #2331).
///
/// The binding shares the node INSERT's transaction on purpose: a lost
/// response must never leave a node row that no key can ever find again, and
/// a duplicate retry must never leave a key bound to a node that rolled back.
/// Worktree/process creation deliberately stays outside this function — the
/// writer mutex is held only for the row writes (issue #1228).
///
/// Returns [`CreateAgentNodeOutcome::Replayed`] when the key was already bound,
/// so a retry (or a concurrent duplicate tap) is a read, not a second node.
/// A same-key/different-content request is a hard conflict: the node INSERT is
/// rolled back and `Err` is returned so the caller can answer 409.
pub fn create_agent_node_with_operation(
    node: NewAgentNode<'_>,
    configuration: Option<&crate::preferences::spawn_configurations::SpawnConfiguration>,
    operation: &CreateOperationBinding,
) -> Result<CreateAgentNodeOutcome, CreateNodeWithOperationError> {
    let env = resolve_spawn_env(
        node.provider,
        node.worktree_path,
        node.use_worktree,
        node.env,
    );
    let snapshot = configuration
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let node = NewAgentNode {
        env,
        spawn_configuration: snapshot.as_deref(),
        ..node
    };

    let mut db = write_conn();
    let tx = db.transaction()?;

    let node = create_agent_node_configured_inner_with_policy(&tx, node, true)?;

    match super::create_operation::bind_create_operation_tx(
        &tx,
        &operation.key,
        &operation.fingerprint,
        node.id,
    )? {
        super::create_operation::CreateBindOutcome::Bound { .. } => {
            tx.commit()?;
            Ok(CreateAgentNodeOutcome::Created(node))
        }
        // Another request already bound this key to the same node. Read the
        // *recorded* node inside this transaction, then drop it so this request's
        // duplicate node row rolls back. Reading here rather than after the drop
        // avoids acquiring a second connection while the writer guard is still
        // held — the repo's no-nested-connection rule.
        super::create_operation::CreateBindOutcome::Replay { node_id } => {
            let existing = get_agent_node_by_id_inner(&tx, node_id)?;
            drop(tx);
            Ok(CreateAgentNodeOutcome::Replayed(existing))
        }
        // Same key, different content. Roll the node INSERT back so the
        // rejected request leaves nothing behind.
        super::create_operation::CreateBindOutcome::Conflict => {
            Err(CreateNodeWithOperationError::KeyConflict {
                key: operation.key.clone(),
            })
        }
    }
}

/// Why [`create_agent_node_with_operation`] refused to create.
#[derive(Debug)]
pub enum CreateNodeWithOperationError {
    /// The key is already bound to a *different* normalized request.
    KeyConflict { key: String },
    /// A real database failure (lock, IO, corruption).
    Backend { source: rusqlite::Error },
}

impl From<rusqlite::Error> for CreateNodeWithOperationError {
    fn from(source: rusqlite::Error) -> Self {
        Self::Backend { source }
    }
}

impl std::fmt::Display for CreateNodeWithOperationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::KeyConflict { key } => {
                write!(
                    f,
                    "operation key already used for a different request: {key}"
                )
            }
            Self::Backend { source } => write!(f, "{source}"),
        }
    }
}

/// Resolve the spawn `EnvType` from the harness config, the resolved
/// worktree path, and the caller-supplied default. Shared by
/// [`create_agent_node`] and [`create_agent_node_inner`] so the
/// harness-runtime fallback is computed once per call rather than
/// duplicated between the public wrapper and the per-test helper.
fn resolve_spawn_env(
    provider: &str,
    worktree_path: Option<&str>,
    use_worktree: bool,
    default: EnvType,
) -> EnvType {
    crate::preferences::harness_runtime(provider)
        .unwrap_or_else(|| fallback_spawn_env(worktree_path, use_worktree, default))
}

/// [`resolve_spawn_env`] against an explicit store.
///
/// The caller owns the store, so the harness runtime this resolves comes from
/// *that* store's stored harness profiles (issue #1482).
#[cfg(test)]
// allow-test-in-production: the store-scoped twin of `resolve_spawn_env`, reached
// from the sibling suite that owns a store.
fn resolve_spawn_env_from(
    store: &crate::preferences::PreferencesStore,
    provider: &str,
    worktree_path: Option<&str>,
    use_worktree: bool,
    default: EnvType,
) -> EnvType {
    crate::preferences::harness_runtime_from(store, provider)
        .unwrap_or_else(|| fallback_spawn_env(worktree_path, use_worktree, default))
}

/// The environment a node falls back to when its provider names no known
/// harness: the worktree path's own environment, else the caller's default.
fn fallback_spawn_env(
    worktree_path: Option<&str>,
    use_worktree: bool,
    default: EnvType,
) -> EnvType {
    worktree_path
        .filter(|path| use_worktree && !path.trim().is_empty())
        .map(|path| crate::env::resolve_raw_path(path).env_type)
        .unwrap_or(default)
}

/// Per-test isolated variant of [`create_agent_node`] (issue #1691).
/// The public function locks the process-global writer; this helper
/// takes an explicit `&Connection` so parallel tests can each operate
/// against their own in-memory DB.
///
/// `env` is the *resolved* spawn environment. Production callers
/// ([`create_agent_node`]) run [`resolve_spawn_env`] first because the
/// env depends on the harness config and worktree path; test callers
/// pass the env directly because the test knows the env it wants and
/// does not need harness-runtime fallback.
// Only the per-test helpers below reach this without the writer lock, so it
// is compiled for tests alone rather than suppressed in every build
// (issue #2450).
#[cfg(test)]
pub(crate) fn create_agent_node_inner(
    db: &Connection,
    node: NewAgentNode<'_>,
) -> SqlResult<AgentNode> {
    // The per-test helper never carries a saved configuration: `env` is the
    // *resolved* spawn environment the test asked for (see the doc comment),
    // and there is no snapshot to serialise.
    let node = NewAgentNode {
        spawn_configuration: None,
        ..node
    };
    create_agent_node_configured_inner(db, node)
}

/// Isolated connection seam for creating a node with its immutable spawn
/// configuration snapshot in the initial INSERT. Keeping the snapshot in
/// this helper avoids a second write and lets database tests use their own
/// in-memory connection instead of the process-global writer.
pub(crate) fn create_agent_node_configured_inner(
    db: &Connection,
    node: NewAgentNode<'_>,
) -> SqlResult<AgentNode> {
    create_agent_node_configured_inner_with_policy(db, node, false)
}

fn create_agent_node_configured_inner_with_policy(
    db: &Connection,
    node: NewAgentNode<'_>,
    reserve_worktree_identity: bool,
) -> SqlResult<AgentNode> {
    let NewAgentNode {
        mesh_id,
        name,
        path,
        branch,
        env,
        provider,
        worktree_name,
        source_issue,
        source_pr,
        source_pr_pinned_sha,
        use_worktree,
        head_repo_owner,
        head_repo_clone_url,
        worktree_path,
        spawn_configuration,
    } = node;
    let identity_base = if use_worktree {
        worktree_name.unwrap_or(name)
    } else {
        name
    };
    let reserve_identity = use_worktree
        && !identity_base.trim().is_empty()
        && (reserve_worktree_identity || source_issue.is_some() || source_pr.is_some());
    let unique_identity = if reserve_identity {
        let mut stmt = db.prepare("SELECT worktree_name FROM agent_nodes WHERE use_worktree = 1 AND worktree_name IS NOT NULL")?;
        let names = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<SqlResult<std::collections::HashSet<_>>>()?;
        crate::session_naming::disambiguate_node_name(identity_base, &names)
    } else {
        identity_base.to_string()
    };
    let relocated = if unique_identity != identity_base {
        worktree_path.and_then(|p| {
            p.rfind(['/', '\\'])
                .map(|i| format!("{}{unique_identity}", &p[..=i]))
        })
    } else {
        None
    };
    let worktree_path = relocated.as_deref().or(worktree_path);
    let worktree_name = if unique_identity != identity_base {
        worktree_name.map(|_| unique_identity.as_str())
    } else {
        worktree_name
    };
    // Append at the end of this mesh's grid order. New nodes land last so an
    // existing arrangement isn't disturbed by a fresh spawn.
    let next_position: i64 = db.query_row(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM agent_nodes WHERE mesh_id = ?1",
        params![mesh_id],
        |row| row.get(0),
    )?;
    // Stamp `status_changed_at` explicitly rather than leaning on the column
    // DEFAULT: a DB migrated from pre-v14 added the column nullable with NO
    // default (SQLite can't ALTER-add a non-constant default), so an INSERT that
    // omitted it would store NULL and break the coordinator digest query.
    // Normalize blank worktree_path to NULL — a hand-edited empty string
    // must read back as `None` (legacy fallback), not as a bare empty dir
    // (issue #1519).
    let worktree_path = worktree_path.map(str::trim).filter(|s| !s.is_empty());
    db.execute(
        "INSERT INTO agent_nodes (mesh_id, name, path, branch, env, provider, status, worktree_name, source_issue, source_pr, source_pr_pinned_sha, use_worktree, position, status_changed_at, head_repo_owner, head_repo_clone_url, worktree_path, spawn_configuration)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'idle', ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        params![
            mesh_id,
            name,
            path,
            branch,
            env.to_string(),
            provider,
            worktree_name,
            source_issue,
            source_pr,
            source_pr_pinned_sha,
            if use_worktree { 1 } else { 0 },
            next_position,
            chrono::Utc::now().to_rfc3339(),
            head_repo_owner,
            head_repo_clone_url,
            worktree_path,
            spawn_configuration,
        ],
    )?;
    let id = db.last_insert_rowid();
    get_agent_node_by_id_inner(db, id)
}

/// Persist new grid positions for a batch of agent nodes (drag-to-reorder).
/// Callers send the full new ordering for the affected mesh so the DB stays in
/// sync with the frontend's optimistic update. Mirrors `update_mesh_positions_batch`.
pub fn update_agent_node_positions_batch(updates: &[(i64, i64)]) -> SqlResult<()> {
    if updates.is_empty() {
        return Ok(());
    }
    let db = write_conn();
    update_agent_node_positions_batch_inner(&db, updates)
}

/// Test-facing entry point mirroring [`update_agent_node_positions_batch`]
/// (issue #1746). See [`crate::db::mesh::update_mesh_positions_batch_inner`]
/// for the rationale and the chunk-size math; the two helpers share the
/// same shape — only the table name differs.
pub(crate) fn update_agent_node_positions_batch_inner(
    conn: &Connection,
    updates: &[(i64, i64)],
) -> SqlResult<()> {
    if updates.is_empty() {
        return Ok(());
    }
    const CHUNK_SIZE: usize = 300;
    let tx = conn.unchecked_transaction()?;
    for chunk in updates.chunks(CHUNK_SIZE) {
        let mut case_sql = String::with_capacity(64 + chunk.len() * 24);
        case_sql.push_str("UPDATE agent_nodes SET position = CASE id ");
        for i in 0..chunk.len() {
            let _ = write!(case_sql, "WHEN ?{} THEN ?{} ", 2 * i + 1, 2 * i + 2,);
        }
        case_sql.push_str("END WHERE id IN (");
        for i in 0..chunk.len() {
            if i > 0 {
                case_sql.push(',');
            }
            let _ = write!(case_sql, "?{}", 2 * i + 1);
        }
        case_sql.push(')');

        let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() * 2);
        for (id, pos) in chunk {
            params_vec.push(id);
            params_vec.push(pos);
        }
        tx.execute(&case_sql, params_vec.as_slice())?;
    }
    tx.commit()
}

/// Rename IPC only — writes `name` alone and is **not** the spawn-path
/// Mixing the two would reintroduce the bug.
pub fn update_agent_node_name(id: i64, name: &str) -> SqlResult<()> {
    let db = write_conn();
    db.execute(
        "UPDATE agent_nodes SET name = ?1 WHERE id = ?2",
        params![name, id],
    )?;
    Ok(())
}

pub(crate) fn auto_name_agent_node(
    id: i64,
    expected_name: &str,
    expected_session_id: Option<&str>,
    name: &str,
) -> SqlResult<bool> {
    let changed = write_conn().execute(
        "UPDATE agent_nodes SET name = ?1 WHERE id = ?2 AND name = ?3
         AND cli_session_id IS ?4 AND status <> 'archived'",
        params![name, id, expected_name, expected_session_id],
    )?;
    Ok(changed != 0)
}

/// Legacy two-half adoption (`name` + `worktree_name`, issue #1080) kept for
/// the `db::tests` pins. Production spawns use
/// [`adopt_manual_pool_slug_with_path`], which adds the third half
/// (`worktree_path`, issue #1519). Test-only, like the pins that call it.
#[cfg(test)]
pub(crate) fn adopt_manual_pool_slug_inner(
    conn: &Connection,
    id: i64,
    slug: &str,
) -> SqlResult<()> {
    conn.execute(
        "UPDATE agent_nodes SET name = ?1, worktree_name = ?1 WHERE id = ?2",
        params![slug, id],
    )?;
    Ok(())
}

/// Adopt the pool's slug AND persist the exact resolved `worktree_path`
/// (issue #1519). Manual warm claims resolve onto the already-on-disk
/// pool directory (`entry.path`), which differs from the stage-1
/// throwaway `worktree_path` the row was created with — without this
/// third half of the adoption the close path would derive its removal
/// directory from a stale path and leak the live worktree. Issue/PR
/// spawns don't call this (their pool dir is moved onto the node's own
/// `gh{N}-`/`pr{N}-` target, which the row already stores).
pub fn adopt_manual_pool_slug_with_path(
    id: i64,
    slug: &str,
    worktree_path: Option<&str>,
) -> SqlResult<()> {
    let db = write_conn();
    adopt_manual_pool_slug_with_path_inner(&db, id, slug, worktree_path)
}

pub(crate) fn adopt_manual_pool_slug_with_path_inner(
    conn: &Connection,
    id: i64,
    slug: &str,
    worktree_path: Option<&str>,
) -> SqlResult<()> {
    let worktree_path = worktree_path.map(str::trim).filter(|s| !s.is_empty());
    conn.execute(
        "UPDATE agent_nodes SET worktree_name = ?1, worktree_path = ?2 WHERE id = ?3",
        params![slug, worktree_path, id],
    )?;
    Ok(())
}

/// Update an agent node's `provider` column. Used by the Regenerate
/// command (issue #774 / #775) to swap a node's Model Provider on
/// respawn. Stores the opaque harness/profile id verbatim — the
/// resolver shim normalises to a `Provider` enum at the spawn seam,
/// so the caller can pass either a bare `harness` id or a composite
/// `<harness>:<provider_id>` Spawn Option id (issue #575). The
/// underlying SQL is a plain one-column UPDATE; passing the same
/// value the column already carries rewrites the row to itself,
/// which is harmless (the trigger is a Regenerate, not a hot loop)
/// and avoids the need for an `AND provider <> ?1` guard that could
/// silently drop a real rewrite if the comparison string ever drifted
/// from the column's storage form.
#[cfg(test)]
// allow-test-in-production: this test-only helper predates the sibling-test-file rule; the
// issue #1482 migration edits it in place, and relocating the pre-existing suite is out of scope.
pub fn set_agent_node_provider(id: i64, provider: &str) -> SqlResult<()> {
    let runtime = match crate::preferences::harness_runtime(provider) {
        Some(runtime) => runtime,
        None => match get_agent_node_by_id(id) {
            Ok(node) => {
                crate::env::resolve_raw_path(&crate::env::node_working_path(&node).raw_path)
                    .env_type
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(()),
            Err(error) => return Err(error),
        },
    }
    .to_string();
    let db = write_conn();
    db.execute(
        "UPDATE agent_nodes SET provider = ?1, env = ?3, spawn_configuration = NULL WHERE id = ?2",
        params![provider, id, runtime],
    )?;
    Ok(())
}

/// [`set_agent_node_provider`] against an explicit store.
///
/// The caller owns the store, so the harness runtime this node resolves comes
/// from *that* store's stored harness profiles (issue #1482).
#[cfg(test)]
// allow-test-in-production: the store-scoped twin of `set_agent_node_provider`, reached
// from the sibling suite that owns a store.
pub fn set_agent_node_provider_from(
    store: &crate::preferences::PreferencesStore,
    id: i64,
    provider: &str,
) -> SqlResult<()> {
    let runtime = match crate::preferences::harness_runtime_from(store, provider) {
        Some(runtime) => runtime,
        None => match get_agent_node_by_id(id) {
            Ok(node) => {
                crate::env::resolve_raw_path(&crate::env::node_working_path(&node).raw_path)
                    .env_type
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(()),
            Err(error) => return Err(error),
        },
    }
    .to_string();
    let db = write_conn();
    db.execute(
        "UPDATE agent_nodes SET provider = ?1, env = ?3, spawn_configuration = NULL WHERE id = ?2",
        params![provider, id, runtime],
    )?;
    Ok(())
}

pub fn replace_node_launch(
    id: i64,
    value: &crate::preferences::spawn_configurations::SpawnConfiguration,
    runtime: EnvType,
) -> Result<(), DbError> {
    let json = serde_json::to_string(value)?;
    let db = write_conn();
    let changed = db.execute(
        "UPDATE agent_nodes SET provider = ?1, env = ?2, spawn_configuration = ?3 WHERE id = ?4",
        params![value.spawn_option_id, runtime.to_string(), json, id],
    )?;
    if changed == 0 {
        return Err(DbError::not_found("Agent Node no longer exists"));
    }
    Ok(())
}

/// Set (or clear) an agent node's `is_pinned` flag (wayfinder #982 /
/// ticket #984). The Pinned Grid view mode (ticket #986) renders every
/// node whose `is_pinned = true`, regardless of mesh or status, so the
/// user can build a curated cross-mesh focus list. Returns the number of
/// rows updated so the caller can distinguish "node not found" (zero) from
/// "successfully persisted" (one) — same contract as
/// `update_agent_node_positions` and `set_agent_node_provider`. Mirrors
/// the unconditional single-column UPDATE shape (no `AND is_pinned <> ?1`
/// guard) because writing the same value the column already carries is
/// harmless — the trigger is a UI toggle, not a hot loop.
pub fn set_agent_node_pinned(id: i64, pinned: bool) -> SqlResult<usize> {
    let db = write_conn();
    set_agent_node_pinned_inner(&db, id, pinned)
}

/// Lock-free `_inner` so the migration tests in `db::migration_tests` can
/// exercise the production SQL against an in-memory fixture; duplicating
/// the SQL in the test silently drifts when this path changes.
pub(crate) fn set_agent_node_pinned_inner(
    conn: &Connection,
    id: i64,
    pinned: bool,
) -> SqlResult<usize> {
    conn.execute(
        "UPDATE agent_nodes SET is_pinned = ?1 WHERE id = ?2",
        params![if pinned { 1 } else { 0 }, id],
    )
}

/// Flip an agent node's `is_pinned` flag and return the new value
/// (wayfinder #982 / ticket #984). The return type carries the post-flip
/// state so the frontend store can patch the local entry directly without
/// a follow-up `get_agent_node_by_id` round-trip — same shape as
/// `regenerate_agent_node` (issue #774), which also returns the
/// post-write `AgentNode`.
///
/// The flip is atomic in SQLite: a single `UPDATE ... SET is_pinned = 1 -
/// is_pinned ... RETURNING is_pinned` writes and reads back the new value
/// in one statement. `RETURNING` requires SQLite ≥ 3.35 (March 2021),
/// which every supported Buildmesh target carries (rusqlite 0.32 bundles
/// SQLite ≥ 3.46, see issue #535 baseline). On a missing id the statement
/// still succeeds (0 rows), but `RETURNING` then yields no row — we map
/// that to `Ok(None)` and the caller surfaces "node not found" from the
/// surrounding `#[command]` wrapper rather than faking a flipped boolean.
pub fn toggle_agent_node_pinned(id: i64) -> SqlResult<Option<bool>> {
    let db = write_conn();
    toggle_agent_node_pinned_inner(&db, id)
}

/// Lock-free `_inner` so the migration tests in `db::migration_tests` can
/// exercise the production SQL against an in-memory fixture.
pub(crate) fn toggle_agent_node_pinned_inner(
    conn: &Connection,
    id: i64,
) -> SqlResult<Option<bool>> {
    let mut stmt = conn.prepare(
        "UPDATE agent_nodes SET is_pinned = 1 - is_pinned \
         WHERE id = ?1 \
         RETURNING is_pinned",
    )?;
    let mut rows = stmt.query(params![id])?;
    match rows.next()? {
        Some(row) => {
            let new: i32 = row.get(0)?;
            Ok(Some(new != 0))
        }
        None => Ok(None),
    }
}

pub fn get_agent_node_by_id(id: i64) -> SqlResult<AgentNode> {
    let db = read_conn()?;
    get_agent_node_by_id_inner(&db, id)
}

pub fn list_agent_nodes() -> SqlResult<Vec<AgentNode>> {
    let db = read_conn()?;
    let mut stmt = db.prepare_cached(
        &format!("SELECT {} FROM agent_nodes WHERE status != 'archived' ORDER BY mesh_id ASC, position ASC, created_at ASC", AGENT_NODE_COLUMNS)
    )?;
    let rows = stmt.query_map([], map_agent_node_row)?;
    rows.collect()
}

pub fn list_agent_nodes_by_mesh(mesh_id: i64) -> SqlResult<Vec<AgentNode>> {
    let db = read_conn()?;
    let mut stmt = db.prepare_cached(&format!(
        "SELECT {} FROM agent_nodes WHERE mesh_id = ?1 ORDER BY position ASC, created_at ASC",
        AGENT_NODE_COLUMNS
    ))?;
    let rows = stmt.query_map(params![mesh_id], map_agent_node_row)?;
    rows.collect()
}

pub fn list_active_agent_nodes_by_mesh(mesh_id: i64) -> SqlResult<Vec<AgentNode>> {
    let db = read_conn()?;
    list_active_agent_nodes_by_mesh_inner(&db, mesh_id)
}

pub(crate) fn list_active_agent_nodes_by_mesh_inner(
    conn: &Connection,
    mesh_id: i64,
) -> SqlResult<Vec<AgentNode>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {} FROM agent_nodes WHERE mesh_id = ?1 AND status != 'archived' \
         ORDER BY position ASC, created_at ASC",
        AGENT_NODE_COLUMNS
    ))?;
    let rows = stmt.query_map(params![mesh_id], map_agent_node_row)?;
    rows.collect()
}

pub fn list_agent_history() -> SqlResult<Vec<crate::models::AgentHistoryEntry>> {
    let conn = read_conn()?;
    list_agent_history_inner(&conn)
}

pub(crate) fn list_agent_history_inner(
    conn: &Connection,
) -> SqlResult<Vec<crate::models::AgentHistoryEntry>> {
    // `status_changed_at` is already part of `AGENT_NODE_COLUMNS`, so only
    // `session_started_at` is appended. Both are read by column name so a
    // schema addition cannot shift them. Both are nullable: a pre-v14 row has
    // no `status_changed_at`, and a node that never ran has no
    // `session_started_at`. Reading them as `Option` keeps one NULL row from
    // erroring the whole list. `status_changed_at` is normalized through
    // `parse_db_timestamp`, the same as `created_at`.
    let mut stmt = conn.prepare(&format!(
        "SELECT {}, session_started_at FROM agent_nodes ORDER BY created_at DESC, id DESC",
        AGENT_NODE_COLUMNS
    ))?;
    let rows = stmt.query_map([], |row| {
        let node = map_agent_node_row(row)?;
        Ok(crate::models::AgentHistoryEntry {
            status_changed_at: row
                .get::<_, Option<String>>("status_changed_at")?
                .map(|raw| parse_db_timestamp(&raw)),
            session_started_at: row.get::<_, Option<i64>>("session_started_at")?,
            node,
        })
    })?;
    rows.collect()
}

/// One node's [`AgentHistoryEntry`]: the row plus the two timestamps the
/// Node Glance reports (how long in this state, how long this session has run).
/// A missing node is `QueryReturnedNoRows`, so the caller can tell absence from
/// a failed read.
pub fn get_agent_history_entry(id: i64) -> SqlResult<crate::models::AgentHistoryEntry> {
    let conn = read_conn()?;
    get_agent_history_entry_inner(&conn, id)
}

pub(crate) fn get_agent_history_entry_inner(
    conn: &Connection,
    id: i64,
) -> SqlResult<crate::models::AgentHistoryEntry> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {}, session_started_at FROM agent_nodes WHERE id = ?1",
        AGENT_NODE_COLUMNS
    ))?;
    stmt.query_row(params![id], |row| {
        let node = map_agent_node_row(row)?;
        Ok(crate::models::AgentHistoryEntry {
            status_changed_at: row
                .get::<_, Option<String>>("status_changed_at")?
                .map(|raw| parse_db_timestamp(&raw)),
            session_started_at: row.get::<_, Option<i64>>("session_started_at")?,
            node,
        })
    })
}

pub fn reopen_agent_node(id: i64) -> SqlResult<AgentNode> {
    reopen_agent_node_inner(&write_conn(), id)
}

pub(crate) fn reopen_agent_node_inner(conn: &Connection, id: i64) -> SqlResult<AgentNode> {
    update_agent_node_status_if_inner(conn, id, SessionStatus::Suspended, SessionStatus::Archived)?;
    get_agent_node_by_id_inner(conn, id)
}

pub fn update_agent_node_status(id: i64, status: SessionStatus) -> SqlResult<()> {
    let db = write_conn();
    // Single choke point for status transitions; the coordinator digest
    // reads `status_changed_at` for `last_activity`. Stored as RFC3339
    // rather than SQLite's `datetime('now')` (timezone-aware, sortable).
    update_agent_node_status_inner(&db, id, status)
}

/// `_inner` form of [`update_agent_node_status`]. Exists so the race-fix
/// test in `db/agent_node_tests.rs` can exercise the production SQL against
/// an in-memory fixture; duplicating the SQL in the test silently drifts
/// when this path changes (timestamp format, extra column, transaction).
pub fn update_agent_node_status_inner(
    conn: &Connection,
    id: i64,
    status: SessionStatus,
) -> SqlResult<()> {
    conn.execute(
        "UPDATE agent_nodes SET status = ?1, status_changed_at = ?2 WHERE id = ?3",
        params![status.to_db_str(), chrono::Utc::now().to_rfc3339(), id],
    )?;
    Ok(())
}

/// Commit the public observation and its status as one SQLite write. A later
/// process-only transition invalidates the snapshot by changing its revision.
pub(crate) fn commit_agent_lifecycle_inner(
    conn: &Connection,
    payload: &mut crate::agent::session_lifecycle::LifecycleChangedPayload,
    forbidden: &[SessionStatus],
) -> SqlResult<bool> {
    // Delivery health describes the harness integration, not the process, so
    // only a payload the harness actually produced may move the column. Read
    // that before `lifecycle_snapshot_inner` normalises a local process
    // observation's health from the node's current value: afterwards the
    // synthesised `Unverified` would look harness-reported and get persisted,
    // pinning a warning no callback ever earned.
    let harness_reported_health = payload.provider_event.is_some()
        || payload.signal_health != crate::agent::session_lifecycle::SignalHealth::Ok;
    let Some(next_snapshot) = lifecycle_snapshot_inner(conn, payload)? else {
        return Ok(false);
    };
    // Process lifecycle events still update the display status and timestamp,
    // but they cannot clear a negative harness observation. WorkResumed and
    // TurnCompleted are the explicit settled transitions that release it.
    let preserves_circuit_veto = circuit_lifecycle_blocker_inner(conn, payload.session_id)?
        .is_some()
        && crate::circuit::report_admission::lifecycle_blocker(Some(payload)).is_none()
        && !matches!(
            payload.kind,
            crate::agent::session_lifecycle::LifecycleKind::WorkResumed
                | crate::agent::session_lifecycle::LifecycleKind::TurnCompleted
        );
    let snapshot = if preserves_circuit_veto {
        lifecycle_snapshot_json_inner(conn, payload.session_id)?.unwrap_or(next_snapshot)
    } else {
        next_snapshot
    };
    let forbidden_json = serde_json::to_string(
        &forbidden
            .iter()
            .map(SessionStatus::to_db_str)
            .collect::<Vec<_>>(),
    )
    .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let changed = conn.execute(
        "UPDATE agent_nodes SET status=?1, status_changed_at=?2, lifecycle_snapshot=?3,
            signal_health=CASE WHEN ?4 THEN ?5 ELSE signal_health END
         WHERE id=?6 AND status NOT IN (SELECT value FROM json_each(?7))",
        params![
            payload.status.to_db_str(),
            payload.timestamp,
            snapshot,
            harness_reported_health,
            payload.signal_health.to_db_str(),
            payload.session_id,
            forbidden_json
        ],
    )?;
    Ok(changed > 0)
}

/// Commit an observation only while the row still holds the observation it
/// replaces: the same status and `status_changed_at`. Any write in between
/// (a hook, a kill, another keystroke) moves the timestamp and wins.
pub(crate) fn commit_lifecycle_if_current_inner(
    conn: &Connection,
    payload: &mut crate::agent::session_lifecycle::LifecycleChangedPayload,
    expected_status: SessionStatus,
    expected_changed_at: &str,
) -> SqlResult<bool> {
    let Some(snapshot) = lifecycle_snapshot_inner(conn, payload)? else {
        return Ok(false);
    };
    let changed = conn.execute(
        "UPDATE agent_nodes SET status=?1, status_changed_at=?2, lifecycle_snapshot=?3
         WHERE id=?4 AND status=?5 AND status_changed_at=?6",
        params![
            payload.status.to_db_str(),
            payload.timestamp,
            snapshot,
            payload.session_id,
            expected_status.to_db_str(),
            expected_changed_at
        ],
    )?;
    Ok(changed > 0)
}

/// Promote a `spawning` row and store that envelope in the same write.
///
/// The predicate is the early-exit race guard: any other status, including
/// the reader's `error`, is left untouched. Delivery health is copied onto
/// the snapshot so the published envelope matches the row, and it is not
/// written back to the column. Surviving startup is not a harness report.
pub(crate) fn commit_spawn_promotion_inner(
    conn: &Connection,
    payload: &mut crate::agent::session_lifecycle::LifecycleChangedPayload,
) -> SqlResult<bool> {
    let Some(next_snapshot) = lifecycle_snapshot_inner(conn, payload)? else {
        return Ok(false);
    };
    let snapshot = if circuit_lifecycle_blocker_inner(conn, payload.session_id)?.is_some() {
        lifecycle_snapshot_json_inner(conn, payload.session_id)?.unwrap_or(next_snapshot)
    } else {
        next_snapshot
    };
    let changed = conn.execute(
        "UPDATE agent_nodes SET status=?1, status_changed_at=?2, lifecycle_snapshot=?3 \
         WHERE id=?4 AND status='spawning'",
        params![
            payload.status.to_db_str(),
            payload.timestamp,
            snapshot,
            payload.session_id
        ],
    )?;
    Ok(changed > 0)
}

/// Normalize local process observations with the node's current delivery
/// health, then serialize the exact payload persisted alongside its status.
/// `None` means the node row no longer exists.
fn lifecycle_snapshot_inner(
    conn: &Connection,
    payload: &mut crate::agent::session_lifecycle::LifecycleChangedPayload,
) -> SqlResult<Option<String>> {
    use crate::agent::session_lifecycle::SignalHealth;
    use rusqlite::OptionalExtension;
    if payload.provider_event.is_none() && payload.signal_health == SignalHealth::Ok {
        let health = conn
            .query_row(
                "SELECT signal_health FROM agent_nodes WHERE id=?1",
                [payload.session_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?;
        let Some(health) = health else {
            return Ok(None);
        };
        payload.signal_health = health
            .as_deref()
            .and_then(SignalHealth::from_db_str)
            .unwrap_or(SignalHealth::Unverified);
    }
    serde_json::to_string(payload)
        .map(Some)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}

/// Conditional `update_agent_node_status`. Returns whether the row matched.
///
/// Issue #654 — the orchestrator's delayed `Spawning → Running` promotion;
/// no-op if the reader thread's early-exit Error write already won.
pub fn update_agent_node_status_if(
    id: i64,
    new: SessionStatus,
    expected: SessionStatus,
) -> SqlResult<bool> {
    let db = write_conn();
    update_agent_node_status_if_inner(&db, id, new, expected)
}

/// `_inner` form of [`update_agent_node_status_if`].
///
/// The `AND status = ?4` predicate means a no-op match leaves
/// `status_changed_at` untouched, so the coordinator's `last_activity`
/// keeps reporting the real event (e.g. the reader's Error write) rather
/// than a phantom orchestrator activity timestamp.
pub fn update_agent_node_status_if_inner(
    conn: &Connection,
    id: i64,
    new: SessionStatus,
    expected: SessionStatus,
) -> SqlResult<bool> {
    let changed = conn.execute(
        "UPDATE agent_nodes SET status = ?1, status_changed_at = ?2 \
         WHERE id = ?3 AND status = ?4",
        params![
            new.to_db_str(),
            chrono::Utc::now().to_rfc3339(),
            id,
            expected.to_db_str(),
        ],
    )?;
    Ok(changed > 0)
}

/// Inverse of [`update_agent_node_status_if`]: write `new` UNLESS current
/// status is in `forbidden`. Issue #654 — both writers (orchestrator's
/// `Spawning`, reader's `Error`) forbid the terminal set so whichever
/// fires first sticks and the other becomes a no-op.
pub fn update_agent_node_status_unless_in(
    id: i64,
    new: SessionStatus,
    forbidden: &[SessionStatus],
) -> SqlResult<bool> {
    let db = write_conn();
    update_agent_node_status_unless_in_inner(&db, id, new, forbidden)
}

pub fn update_agent_node_status_unless_in_inner(
    conn: &Connection,
    id: i64,
    new: SessionStatus,
    forbidden: &[SessionStatus],
) -> SqlResult<bool> {
    if forbidden.is_empty() {
        // Disjoint surface from `update_agent_node_status_inner`: an empty
        // forbidden list would match every row, which is exactly that
        // primitive's job.
        return Err(rusqlite::Error::InvalidQuery);
    }
    // Positional placeholders (`?N`) so SQLite parameterises every value —
    // no SQL injection surface, no enum-name interpolation.
    let placeholders = forbidden
        .iter()
        .enumerate()
        .map(|(i, _)| format!("?{}", i + 4))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "UPDATE agent_nodes SET status = ?1, status_changed_at = ?2 \
         WHERE id = ?3 AND status NOT IN ({placeholders})"
    );
    let now = chrono::Utc::now().to_rfc3339();
    // `SessionStatus::to_db_str` returns `&'static str`, so the slice of
    // refs is `&'static [&'static str]` — no lifetime juggling required,
    // just collect the static refs into a Vec and pass to execute.
    let new_str: &'static str = new.to_db_str();
    let forbidden_strs: Vec<&'static str> = forbidden.iter().map(|f| f.to_db_str()).collect();
    let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(3 + forbidden.len());
    params_vec.push(&new_str);
    params_vec.push(&now);
    params_vec.push(&id);
    for s in &forbidden_strs {
        params_vec.push(s);
    }
    let changed = conn.execute(&sql, params_vec.as_slice())?;
    Ok(changed > 0)
}

// Only the `archive_agent_node` test-bridge handler (dev-gated, issue #2153)
// and unit tests archive a node, so a shipped build drops the path entirely.
#[cfg(any(test, debug_assertions, feature = "dev-tools"))]
pub fn archive_agent_node(id: i64) -> SqlResult<()> {
    update_agent_node_status(id, SessionStatus::Archived)
}

/// Update the persisted hook/attention signal health for an agent node
/// (issue #1364 §3). `None` clears the column (back to "no provisioning
/// outcome / no callback yet").
pub fn update_agent_node_signal_health(
    id: i64,
    health: Option<crate::agent::session_lifecycle::SignalHealth>,
) -> SqlResult<()> {
    let db = write_conn();
    update_agent_node_signal_health_inner(&db, id, health)
}

pub(crate) fn update_agent_node_signal_health_inner(
    conn: &Connection,
    id: i64,
    health: Option<crate::agent::session_lifecycle::SignalHealth>,
) -> SqlResult<()> {
    conn.execute(
        "UPDATE agent_nodes SET signal_health = ?1 WHERE id = ?2",
        params![health.map(|h| h.to_db_str()), id],
    )?;
    Ok(())
}

/// Record "hooks are installed, this process has not delivered yet" without
/// discarding what the node already proved. Installation is an expectation, not
/// evidence, so it may only replace a value that likewise records an
/// expectation: an unknown (NULL) health, or `unavailable` from a *previous*
/// provisioning attempt, which a successful install supersedes. A health earned
/// by a delivered callback (`ok`, `degraded`) is evidence and is never
/// downgraded. Returns whether this call wrote that expectation.
pub fn mark_agent_node_signal_unverified(id: i64) -> SqlResult<bool> {
    let db = write_conn();
    mark_agent_node_signal_unverified_inner(&db, id)
}

pub(crate) fn mark_agent_node_signal_unverified_inner(
    conn: &Connection,
    id: i64,
) -> SqlResult<bool> {
    // Only the two expectation-valued states are writable, so re-provisioning an
    // already-unproven node matches no row and the return value stays honest
    // (SQLite counts a row as changed even when the value is identical, so a
    // wider predicate would report a write that did not happen).
    let changed = conn.execute(
        "UPDATE agent_nodes SET signal_health = 'unverified' \
         WHERE id = ?1 AND (signal_health IS NULL OR signal_health = 'unavailable')",
        [id],
    )?;
    Ok(changed > 0)
}

/// Update the persisted CLI session id for an agent node. For the fill-only
/// variant used by attention-hook fallback, see `set_cli_session_id_if_missing`.
pub fn update_cli_session_id(id: i64, cli_id: &str) -> SqlResult<()> {
    let db = write_conn();
    db.execute(
        "UPDATE agent_nodes SET cli_session_id = ?1 WHERE id = ?2",
        params![cli_id, id],
    )?;
    Ok(())
}

/// Remove the identity of a conversation that is deliberately being replaced
/// with a fresh spawn (for example, after a cross-harness regenerate).
pub fn clear_cli_session_id(id: i64) -> SqlResult<()> {
    let db = write_conn();
    clear_cli_session_id_inner(&db, id)
}

pub(crate) fn clear_cli_session_id_inner(conn: &Connection, id: i64) -> SqlResult<()> {
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = NULL, session_started_at = ?1 WHERE id = ?2",
        params![chrono::Utc::now().timestamp_millis(), id],
    )?;
    Ok(())
}

pub fn session_started_at_ms(id: i64) -> SqlResult<Option<i64>> {
    let conn = read_conn()?;
    session_started_at_ms_inner(&conn, id)
}

pub(crate) fn session_started_at_ms_inner(conn: &Connection, id: i64) -> SqlResult<Option<i64>> {
    match conn.query_row(
        "SELECT session_started_at FROM agent_nodes WHERE id = ?1",
        params![id],
        |row| row.get::<_, Option<i64>>(0),
    ) {
        Ok(value) => Ok(value),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Persist a provider-assigned session id without overwriting an id captured
/// by an earlier, more immediate source. Codex hook callbacks use this as a
/// structured fallback when PTY output did not expose the UUID (issue #1089).
pub fn set_cli_session_id_if_missing(id: i64, cli_id: &str) -> SqlResult<bool> {
    let db = write_conn();
    set_cli_session_id_if_missing_inner(&db, id, cli_id)
}

/// Coherent status and lifecycle timestamp for a reduced-confidence Circuit
/// projection. Poll time must never make an old status look newer than a reply.
pub(crate) struct AgentStatusObservation {
    pub status: SessionStatus,
    pub session_incarnation: Option<String>,
    pub session_id: Option<String>,
    pub observed_at_ms: i64,
    pub source_revision: String,
}

pub(crate) fn agent_status_observation(id: i64) -> SqlResult<AgentStatusObservation> {
    let conn = read_conn()?;
    agent_status_observation_inner(&conn, id)
}

pub(crate) fn agent_status_observation_inner(
    conn: &Connection,
    id: i64,
) -> SqlResult<AgentStatusObservation> {
    conn.query_row("SELECT status,session_started_at,cli_session_id,status_changed_at FROM agent_nodes WHERE id=?1", [id], |row| {
        let status: String = row.get(0)?;
        let incarnation: Option<i64> = row.get(1)?;
        let session_id: Option<String> = row.get(2)?;
        let changed: Option<String> = row.get(3)?;
        Ok(AgentStatusObservation { status:SessionStatus::from_db_str(&status),
            session_incarnation:incarnation.map(|value| value.to_string()), session_id:session_id.clone(),
            observed_at_ms:changed.as_deref().and_then(parse_status_changed_ms).unwrap_or(0),
            source_revision:format!("{status}:{incarnation:?}:{session_id:?}:{changed:?}") })
    })
}

/// Identity of the process and its last lifecycle transition. Continuations
/// observed before user input/regeneration must not write into the new turn.
/// The row's current status revision: its status and `status_changed_at`,
/// the pair a conditional lifecycle write is fenced on.
pub(crate) fn agent_status_revision(id: i64) -> SqlResult<(SessionStatus, String)> {
    read_conn()?.query_row(
        "SELECT status, COALESCE(status_changed_at, '') FROM agent_nodes WHERE id = ?1",
        params![id],
        |row| {
            let status: String = row.get(0)?;
            Ok((SessionStatus::from_db_str(&status), row.get(1)?))
        },
    )
}

pub(crate) fn agent_turn_stamp(id: i64) -> SqlResult<Option<String>> {
    read_conn()?.query_row(
        "SELECT session_started_at, status_changed_at FROM agent_nodes WHERE id = ?1",
        params![id],
        |row| {
            let generation: Option<i64> = row.get(0)?;
            let changed: Option<String> = row.get(1)?;
            Ok(generation.map(|g| format!("{g}:{}", changed.unwrap_or_default())))
        },
    )
}

#[cfg(test)]
pub(crate) fn complete_agent_turn_if_current_inner(
    conn: &Connection,
    id: i64,
    stamp: &str,
) -> SqlResult<bool> {
    Ok(conn.execute(
        "UPDATE agent_nodes SET status='ready', status_changed_at=?3
        WHERE id=?1 AND status='running'
        AND CAST(session_started_at AS TEXT) || ':' || COALESCE(status_changed_at, '') = ?2",
        params![id, stamp, chrono::Utc::now().to_rfc3339()],
    )? == 1)
}

/// Immutable ownership of a Circuit recovery request. Validate it under the
/// same writer transaction as the node mutation, after any writer contention.
pub(crate) struct CircuitRecoveryFence {
    pub run_id: i64,
    pub step_id: String,
    pub attempt: i32,
    pub agent_node_id: i64,
    pub graph: crate::circuit::model::CircuitGraph,
}

pub(crate) fn recover_circuit_agent_turn_inner(
    conn: &Connection,
    fence: &CircuitRecoveryFence,
    stamp: &str,
    payload: &mut crate::agent::session_lifecycle::LifecycleChangedPayload,
) -> SqlResult<bool> {
    use crate::circuit::stepper::{RunState, RunView, StepStatus, StepView};
    use rusqlite::OptionalExtension;
    if payload.session_id != fence.agent_node_id {
        return Ok(false);
    }
    if !matches!(
        payload.status,
        SessionStatus::Ready | SessionStatus::AwaitingInput
    ) {
        return Ok(false);
    }
    let Some(state) = conn
        .query_row(
            "SELECT state FROM autopilot_circuit_runs WHERE id=?1",
            [fence.run_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    else {
        return Ok(false);
    };
    if state != "running" {
        return Ok(false);
    }
    // The view needs the whole of the run's context to judge the step's
    // evidence.
    let Ok(context) = crate::db::circuit::context_store::load_logical(conn, fence.run_id)
        .map(|context| context.runtime())
    else {
        return Ok(false);
    };
    let mut statement = conn.prepare("SELECT node_id,status,attempt,agent_node_id FROM autopilot_circuit_run_steps WHERE run_id=?1")?;
    let steps = statement
        .query_map([fence.run_id], |row| {
            Ok(StepView {
                node_id: row.get(0)?,
                status: StepStatus::from_db_str(&row.get::<_, String>(1)?),
                attempt: row.get(2)?,
                agent_node_id: row.get(3)?,
                outcome: None,
                error: None,
            })
        })?
        .collect::<SqlResult<Vec<_>>>()?;
    let view = RunView {
        run_id: fence.run_id,
        state: RunState::Running,
        context,
        steps,
        graph: fence.graph.clone(),
    };
    let Some(step) = view.step(&fence.step_id) else {
        return Ok(false);
    };
    if step.attempt != fence.attempt
        || !matches!(step.status, StepStatus::Running | StepStatus::Unverified)
        || step
            .agent_node_id
            .or_else(|| view.resolve_target_agent(&step.node_id))
            != Some(fence.agent_node_id)
    {
        return Ok(false);
    }
    if get_agent_node_by_id_inner(conn, fence.agent_node_id)
        .optional()?
        .is_none()
    {
        return Ok(false);
    }
    if view.report_has_known_blockers(&fence.step_id)
        || circuit_lifecycle_blocker_inner(conn, fence.agent_node_id)?.is_some()
    {
        return Ok(false);
    }
    // Same rule as `commit_agent_lifecycle_inner`: a local process observation
    // must not persist a normalised health the harness never reported.
    let harness_reported_health = payload.provider_event.is_some()
        || payload.signal_health != crate::agent::session_lifecycle::SignalHealth::Ok;
    let Some(snapshot) = lifecycle_snapshot_inner(conn, payload)? else {
        return Ok(false);
    };
    Ok(conn.execute(
        "UPDATE agent_nodes SET status=?3,status_changed_at=?4,lifecycle_snapshot=?5,
            signal_health=CASE WHEN ?6 THEN ?7 ELSE signal_health END
        WHERE id=?1 AND status='running'
        AND CAST(session_started_at AS TEXT) || ':' || COALESCE(status_changed_at,'')=?2",
        params![
            fence.agent_node_id,
            stamp,
            payload.status.to_db_str(),
            payload.timestamp,
            snapshot,
            harness_reported_health,
            payload.signal_health.to_db_str()
        ],
    )? == 1)
}

/// Parse an `agent_nodes.status_changed_at` value to epoch milliseconds.
///
/// Rows carry either RFC3339 (every status write since migration v14) or
/// SQLite's `datetime('now')` text (the v14 backfill default). Unparseable /
/// absent input yields `None` so callers can fail safe rather than treat a
/// garbage timestamp as "ancient".
pub(crate) fn parse_status_changed_ms(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.timestamp_millis())
        .ok()
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f")
                .ok()
                .map(|dt| dt.and_utc().timestamp_millis())
        })
}

pub(crate) fn agent_turn_stamp_precedes(stamp: &str, completed_at_ms: i64) -> bool {
    let Some((generation, changed)) = stamp.split_once(':') else {
        return false;
    };
    let Ok(generation) = generation.parse::<i64>() else {
        return false;
    };
    let changed_ms = parse_status_changed_ms(changed);
    changed_ms.is_some_and(|changed| completed_at_ms >= generation && completed_at_ms >= changed)
}

pub(crate) fn set_cli_session_id_if_missing_inner(
    conn: &Connection,
    id: i64,
    cli_id: &str,
) -> SqlResult<bool> {
    let changed = conn.execute(
        "UPDATE agent_nodes SET cli_session_id = ?1 \
         WHERE id = ?2 AND (cli_session_id IS NULL OR cli_session_id = '')
         AND NOT EXISTS (SELECT 1 FROM agent_nodes WHERE id != ?2 AND status != 'archived' AND cli_session_id = ?1)",
        params![cli_id, id],
    )?;
    Ok(changed > 0)
}

/// Flip any nodes that cannot be running on startup to `suspended`.
///
/// Covers three states that all mean "we expected this node to be live but
/// its process is gone":
/// - `running` / `awaiting_input`: the agent process died with the app.
/// - `pending`: the two-stage spawn flow created the row in stage-1 but the
///   app crashed before stage-2 (`start_node_background`) could spawn the
///   process. Without this, a stuck `pending` row would render as a
///   perpetual "◌ Starting…" badge with no way to recover.
pub fn mark_running_nodes_suspended() -> SqlResult<usize> {
    let db = write_conn();
    // Deliberately does NOT touch `status_changed_at`: a restart-time suspend is
    // bookkeeping, not agent activity, so the coordinator digest's
    // `last_activity` should keep reporting when the node *actually* last did
    // work (pre-crash), not the moment the app reopened. (See ADR-0008 spine.)
    // `spawning` (issue #654) is included so a crash between process launch
    // and the 3s Running promotion leaves a recoverable `suspended` row.
    let count = db.execute(
        "UPDATE agent_nodes SET status = 'suspended' \
         WHERE status IN ('running', 'awaiting_input', 'pending', 'spawning', 'ready')",
        [],
    )?;
    Ok(count)
}

pub fn list_suspended_nodes() -> SqlResult<Vec<AgentNode>> {
    let db = read_conn()?;
    list_suspended_nodes_inner(&db)
}

pub(crate) fn list_suspended_nodes_inner(db: &Connection) -> SqlResult<Vec<AgentNode>> {
    let mut stmt = db.prepare(
        &format!("SELECT {} FROM agent_nodes WHERE status = 'suspended' AND NOT EXISTS (SELECT 1 FROM legacy_autopilot_retirements r WHERE r.node_id=agent_nodes.id)", AGENT_NODE_COLUMNS)
    )?;
    let rows = stmt.query_map([], map_agent_node_row)?;
    rows.collect()
}

pub fn recover_suspended_cli_session_id(
    node: &AgentNode,
    cli_id: &str,
    generation: Option<i64>,
) -> SqlResult<bool> {
    let conn = write_conn();
    recover_suspended_cli_session_id_inner(&conn, node, cli_id, generation)
}

pub(crate) fn recover_suspended_cli_session_id_inner(
    conn: &Connection,
    node: &AgentNode,
    cli_id: &str,
    generation: Option<i64>,
) -> SqlResult<bool> {
    // The disk scan runs without a DB lock. A user may have launched,
    // regenerated, or deleted the node meanwhile; never write into that run.
    let changed = conn.execute("UPDATE agent_nodes SET cli_session_id = ?1
        WHERE id = ?2 AND status = 'suspended' AND provider = ?3 AND path = ?4
        AND worktree_name IS ?5 AND worktree_path IS ?6
        AND session_started_at IS ?7
        AND (cli_session_id IS NULL OR cli_session_id = '')
        AND NOT EXISTS (SELECT 1 FROM agent_nodes WHERE id != ?2 AND status != 'archived' AND cli_session_id = ?1)",
        params![cli_id, node.id, node.provider, node.path, node.worktree_name, node.worktree_path,
            generation])?;
    Ok(changed > 0)
}

/// Live discovery uses the durable process generation, not the time of the
/// recovery probe. A delayed disk scan must never claim a replacement session.
pub(crate) fn recover_live_cli_session_id(
    node: &AgentNode,
    cli_id: &str,
    generation: i64,
) -> SqlResult<bool> {
    recover_live_cli_session_id_inner(&write_conn(), node, cli_id, generation)
}

pub(crate) fn recover_live_cli_session_id_inner(
    conn: &Connection,
    node: &AgentNode,
    cli_id: &str,
    generation: i64,
) -> SqlResult<bool> {
    let changed = conn.execute("UPDATE agent_nodes SET cli_session_id = ?1
        WHERE id = ?2 AND status IN ('running', 'ready', 'awaiting_input', 'completed', 'spawning')
        AND provider = ?3 AND path = ?4 AND worktree_name IS ?5 AND worktree_path IS ?6
        AND session_started_at = ?7 AND use_worktree = ?8 AND env = ?9
        AND (cli_session_id IS NULL OR cli_session_id = '')
        AND NOT EXISTS (SELECT 1 FROM agent_nodes WHERE id != ?2 AND status != 'archived' AND cli_session_id = ?1)",
        params![cli_id, node.id, node.provider, node.path, node.worktree_name, node.worktree_path,
            generation, node.use_worktree, node.env.to_string()])?;
    Ok(changed > 0)
}

/// Adopt a proven native session continuation (issue #2263).
///
/// The transcript proved `previous` continued into `successor`; this writes
/// that transition under the exact identity and process generation the proof
/// was made against. A node that has since been respawned, restarted, or had
/// its identity captured by another source keeps the newer identity, so a
/// retired process's successor callback is dropped instead of resurrecting a
/// conversation Buildmesh has already moved past.
pub(crate) fn adopt_continued_cli_session_id(
    id: i64,
    previous: &str,
    successor: &str,
    generation: Option<i64>,
) -> SqlResult<bool> {
    adopt_continued_cli_session_id_inner(&write_conn(), id, previous, successor, generation)
}

pub(crate) fn adopt_continued_cli_session_id_inner(
    conn: &Connection,
    id: i64,
    previous: &str,
    successor: &str,
    generation: Option<i64>,
) -> SqlResult<bool> {
    // Same live statuses and single-owner rule as the other identity captures:
    // a suspended or archived node's process is gone, and one live owner per
    // session id is what keeps report binding unambiguous.
    let changed = conn.execute(
        "UPDATE agent_nodes SET cli_session_id = ?3
         WHERE id = ?1 AND cli_session_id = ?2
         AND session_started_at IS ?4
         AND status IN ('running', 'ready', 'awaiting_input', 'completed', 'spawning')
         AND NOT EXISTS (SELECT 1 FROM agent_nodes WHERE id != ?1 AND status != 'archived' AND cli_session_id = ?3)",
        params![id, previous, successor, generation],
    )?;
    Ok(changed > 0)
}

/// Lean existence check for a node's CLI session id (issue #1499). The
/// capture pollers run this on every retry; selecting the full
/// `AGENT_NODE_COLUMNS` projection plus an `AgentNode` allocation (as
/// `get_agent_node_by_id` does) on a hot loop is wasteful. The predicate
/// mirrors `set_cli_session_id_if_missing_inner`'s write guard exactly —
/// present here means a conditional write would be a no-op there.
pub fn cli_session_id_present(id: i64) -> SqlResult<bool> {
    let db = read_conn()?;
    cli_session_id_present_inner(&db, id)
}

pub(crate) fn cli_session_id_present_inner(conn: &Connection, id: i64) -> SqlResult<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_nodes WHERE id = ?1 \
         AND cli_session_id IS NOT NULL AND cli_session_id != '')",
        params![id],
        |row| row.get(0),
    )
}

/// Does an `agent_nodes` row for `id` exist?
///
/// The mobile terminal socket calls this before it creates a fanout channel
/// (issue #2019). Channel creation is otherwise unconditional, so a phone that
/// keeps reconnecting to a node deleted *before the app started* — when the
/// in-memory retirement fence is still empty — would conjure one immortal
/// channel per reconnect. The row is the authority that outlives the process;
/// the fence only covers the window inside one process where a delete commits
/// between the check and the create.
///
/// Uses `read_conn` because the only caller is the async socket path: a bounded
/// checkout surfaces pool exhaustion to that caller instead of blocking a
/// runtime worker.
pub fn agent_node_exists(id: i64) -> SqlResult<bool> {
    let db = read_conn()?;
    agent_node_exists_inner(&db, id)
}

pub(crate) fn agent_node_exists_inner(conn: &Connection, id: i64) -> SqlResult<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_nodes WHERE id = ?1)",
        params![id],
        |row| row.get(0),
    )
}

// --- Zombie-agent reaper (issue #1793) ---
//
// The circuit watchdog cleans up the *run* (PTY reader thread, watcher) but
// leaves the `agent_nodes` row `running`. A node that claimed to be running
// but never produced a session identity or a readable assistant report cannot
// be re-observed, so it is a zombie. The scan is deliberately scoped to
// circuit-piloted nodes (referenced by an `autopilot_circuit_run_steps` row):
// a user's interactive node — e.g. a `terminal`-harness shell that never
// captures a session id — is a legitimate long-running `running` row and must
// never be reaped.

/// Ids of circuit-piloted `running` nodes with no captured session identity
/// whose `status_changed_at` is at least `threshold_ms` old. Pure read.
pub fn list_zombie_candidates(threshold_ms: i64, now_ms: i64) -> SqlResult<Vec<i64>> {
    let db = read_conn()?;
    list_zombie_candidates_inner(&db, threshold_ms, now_ms)
}

pub(crate) const ZOMBIE_CANDIDATES_SQL: &str = "SELECT a.id, a.status_changed_at \
     FROM agent_nodes a \
     WHERE a.status = 'running' \
       AND (a.cli_session_id IS NULL OR TRIM(a.cli_session_id) = '') \
       AND EXISTS (SELECT 1 FROM autopilot_circuit_run_steps s \
                   WHERE s.agent_node_id = a.id) \
       AND NOT EXISTS (SELECT 1 FROM autopilot_circuit_runs r \
           WHERE r.state IN ('pending','running','paused') AND (r.source_agent_node_id=a.id \
               OR EXISTS (SELECT 1 FROM autopilot_circuit_run_steps s WHERE s.run_id=r.id AND s.agent_node_id=a.id)))";

pub(crate) fn list_zombie_candidates_inner(
    conn: &Connection,
    threshold_ms: i64,
    now_ms: i64,
) -> SqlResult<Vec<i64>> {
    let mut stmt = conn.prepare_cached(ZOMBIE_CANDIDATES_SQL)?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    let mut candidates = Vec::new();
    for row in rows {
        let (id, changed) = row?;
        let stale = changed
            .as_deref()
            .and_then(parse_status_changed_ms)
            .is_some_and(|ms| now_ms.saturating_sub(ms) >= threshold_ms);
        if stale {
            candidates.push(id);
        }
    }
    Ok(candidates)
}

/// Transition the supplied nodes to the terminal `Lost` state in one
/// transaction. The `status = 'running'` + session-absent predicate is
/// re-checked per row, so a node that captured an identity (or otherwise left
/// `running`) between the candidate scan and this write is left alone. Returns
/// the ids actually transitioned so the caller can surface each one lock-free.
pub fn reap_zombie_agents(ids: &[i64]) -> SqlResult<Vec<i64>> {
    let mut db = write_conn();
    reap_zombie_agents_inner(&mut db, ids)
}

pub(crate) fn reap_zombie_agents_inner(conn: &mut Connection, ids: &[i64]) -> SqlResult<Vec<i64>> {
    let now = chrono::Utc::now().to_rfc3339();
    let lost = SessionStatus::Lost.to_db_str();
    let tx = conn.transaction()?;
    let mut flipped = Vec::new();
    for id in ids {
        let changed = tx.execute(
            "UPDATE agent_nodes SET status = ?1, status_changed_at = ?2 \
             WHERE id = ?3 AND status = 'running' \
               AND (cli_session_id IS NULL OR TRIM(cli_session_id) = '') \
               AND NOT EXISTS (SELECT 1 FROM autopilot_circuit_runs r \
                   WHERE r.state IN ('pending','running','paused') AND (r.source_agent_node_id=?3 \
                       OR EXISTS (SELECT 1 FROM autopilot_circuit_run_steps s WHERE s.run_id=r.id AND s.agent_node_id=?3)))",
            params![lost, now, id],
        )?;
        if changed > 0 {
            flipped.push(*id);
        }
    }
    tx.commit()?;
    Ok(flipped)
}

// --- Pending worktree removal queue ---
//
// Closing a node deletes its row immediately so the UI can drop it at once, but
// the worktree directory removal is slow and retry-prone. We record the intent
// here (atomically with the row delete) so a background task — or the next app
// launch — can finish the removal. `worktree_path` is UNIQUE so re-enqueuing the
// same path is a no-op rather than a duplicate.
//
// Issue #2139 adds the failure bookkeeping (see `PendingWorktreeRemoval`): a
// removal that can't complete keeps the row with the failed operation, the OS
// error, the attempt count and the backoff deadline, so the drain backs off
// instead of retrying a block it can't clear, and the UI can show a blocked
// cleanup with real evidence and actions rather than an unlabelled warning.

pub(crate) fn enqueue_worktree_removal_inner(
    conn: &Connection,
    path: &str,
    node_name: &str,
) -> SqlResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO pending_worktree_removals (worktree_path, node_name) VALUES (?1, ?2)",
        params![path, node_name],
    )?;
    Ok(())
}

pub(crate) fn list_pending_worktree_removals_inner(
    conn: &Connection,
) -> SqlResult<Vec<PendingWorktreeRemoval>> {
    let mut stmt = conn.prepare(
        "SELECT worktree_path, node_name, attempt_count, last_attempt_at, last_operation, \
         last_error, retry_not_before, notified_error, notified_at FROM \
         pending_worktree_removals ORDER BY id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(PendingWorktreeRemoval {
            worktree_path: row.get(0)?,
            node_name: row.get(1)?,
            attempt_count: row.get(2)?,
            last_attempt_at: row.get(3)?,
            last_operation: row.get(4)?,
            last_error: row.get(5)?,
            retry_not_before: row.get(6)?,
            notified_error: row.get(7)?,
            notified_at: row.get(8)?,
        })
    })?;
    rows.collect()
}

pub(crate) fn delete_pending_worktree_removal_inner(
    conn: &Connection,
    path: &str,
) -> SqlResult<()> {
    conn.execute(
        "DELETE FROM pending_worktree_removals WHERE worktree_path = ?1",
        params![path],
    )?;
    Ok(())
}

/// Persist a failed removal attempt: which step failed, the OS error, when it
/// was attempted, and when the next automatic attempt may run. The attempt
/// count increments (never resets — a path that fails repeatedly must show a
/// growing count), so the row keeps the growing history of an unchanged
/// blocker. The `notified_error` signature is left untouched: notification is
/// a separate decision, made by the caller that knows the current time.
pub(crate) fn record_pending_removal_failure_inner(
    conn: &Connection,
    path: &str,
    operation: &str,
    error: &str,
    last_attempt_at: i64,
    retry_not_before: i64,
) -> SqlResult<()> {
    conn.execute(
        "UPDATE pending_worktree_removals \
         SET attempt_count = attempt_count + 1, \
             last_attempt_at = ?2, \
             last_operation = ?3, \
             last_error = ?4, \
             retry_not_before = ?5 \
         WHERE worktree_path = ?1",
        params![path, last_attempt_at, operation, error, retry_not_before],
    )?;
    Ok(())
}

/// Record the blocker signature the user was told about, and when. The next
/// failure with the same signature is suppressed until
/// [`crate::models::RE_NOTIFY_BLOCKER_MS`] has elapsed, so an unchanged blocker
/// warns once instead of on every drain (issue #2139).
pub(crate) fn mark_pending_removal_notified_inner(
    conn: &Connection,
    path: &str,
    signature: &str,
    notified_at: i64,
) -> SqlResult<()> {
    conn.execute(
        "UPDATE pending_worktree_removals SET notified_error = ?2, notified_at = ?3 \
         WHERE worktree_path = ?1",
        params![path, signature, notified_at],
    )?;
    Ok(())
}

pub(crate) fn delete_agent_node_enqueueing_removal_inner(
    conn: &Connection,
    id: i64,
    removal: Option<(&str, &str)>,
) -> SqlResult<()> {
    conn.execute("DELETE FROM agent_nodes WHERE id = ?1", params![id])?;
    conn.execute(
        "DELETE FROM app_settings WHERE key = ?1",
        params![format!(
            "{}{id}",
            crate::db::semantic_turns::SEMANTIC_TURN_KEY_PREFIX
        )],
    )?;
    if let Some((path, node_name)) = removal {
        enqueue_worktree_removal_inner(conn, path, node_name)?;
    }
    Ok(())
}

/// Delete an agent node row and, in the same transaction, enqueue its worktree
/// for background removal. Doing both atomically is what makes the optimistic
/// close honest: the system can never forget a worktree it owes a cleanup, even
/// if it's killed between the two writes.
pub fn delete_agent_node_enqueueing_removal(
    id: i64,
    removal: Option<(&str, &str)>,
) -> SqlResult<()> {
    let mut db = write_conn();
    let tx = db.transaction()?;
    delete_agent_node_enqueueing_removal_inner(&tx, id, removal)?;
    tx.commit()
}

pub fn list_pending_worktree_removals() -> SqlResult<Vec<PendingWorktreeRemoval>> {
    let db = read_conn()?;
    list_pending_worktree_removals_inner(&db)
}

/// Read a single queued removal (the blocked-cleanup workflow needs the row
/// for one path — e.g. after a user-initiated retry).
pub fn get_pending_worktree_removal(path: &str) -> SqlResult<Option<PendingWorktreeRemoval>> {
    let db = read_conn()?;
    Ok(list_pending_worktree_removals_inner(&db)?
        .into_iter()
        .find(|removal| removal.worktree_path == path))
}

/// Persist the failure bookkeeping for a blocked cleanup (issue #2139).
pub fn record_pending_removal_failure(
    path: &str,
    operation: &str,
    error: &str,
    last_attempt_at: i64,
    retry_not_before: i64,
) -> SqlResult<()> {
    let db = write_conn();
    record_pending_removal_failure_inner(
        &db,
        path,
        operation,
        error,
        last_attempt_at,
        retry_not_before,
    )
}

/// Record which blocker signature the user has been notified about, so the
/// drain can suppress repeats (issue #2139).
pub fn mark_pending_removal_notified(
    path: &str,
    signature: &str,
    notified_at: i64,
) -> SqlResult<()> {
    let db = write_conn();
    mark_pending_removal_notified_inner(&db, path, signature, notified_at)
}

pub fn delete_pending_worktree_removal(path: &str) -> SqlResult<()> {
    let db = write_conn();
    delete_pending_worktree_removal_inner(&db, path)
}

/// Safety net (v19): re-apply the **custom-account** Spawn Option
/// composite-id migration. Called from `lib.rs::setup` after
/// `preferences::init` (because it needs the live
/// `Vec<ProviderAccount>`). The companion to
/// `db::migrations::ensure_agent_node_provider_id_migrated` — together
/// they guarantee a v19+ DB never has a bare proxied-provider id in
/// `agent_nodes.provider` that should have been rewritten.
///
/// **Idempotent**: the underlying migration's `WHERE provider NOT
/// LIKE '%:%'` guard skips rows already in composite form, and the
/// `provider NOT IN (...)` whitelist protects bare `HarnessProfile`
/// ids from being rewritten.
///
/// Moved from `db/mod.rs` as part of issue #1655: `mod.rs` must own
/// connection + init + baseline DDL only — every domain mutation
/// belongs in the module that owns the table.
pub(crate) fn ensure_agent_node_provider_id_custom_accounts_migrated(
    conn: &Connection,
    accounts: &[crate::preferences::ProviderAccount],
) -> SqlResult<()> {
    migrate_agent_node_provider_id_custom_accounts(conn, accounts)
}

/// v19 Spawn Option composite-id migration, **custom-account block**
/// (issue #575 / ADR-0016 §6). Rewrites any bare id that names a
/// `claude_compatible` `ProviderAccount` (a user-configured custom
/// endpoint) to `claude:<id>`. Split from the always-run version so it
/// can be called from `lib.rs::setup` *after* `preferences::init` —
/// the first-class block has no preferences dependency and is
/// therefore safe to run from `db::init`, but the custom-account
/// block needs the live `Vec<ProviderAccount>` (the user's stored
/// `preferences.json` merged with the code-defined defaults).
///
/// **Idempotent**: `WHERE provider NOT LIKE '%:%'` skips already-
/// migrated rows. The `provider NOT IN (...)` whitelist of built-in
/// harness ids protects against accidentally rewriting a custom
/// `HarnessProfile` row whose `id` happens to match a proxied
/// provider id (the two lists are separate, but the SQL guard
/// guarantees the rewrite only fires for rows that look like bare
/// `ProviderAccount` ids, never bare `HarnessProfile` ids).
///
/// **Filter on `enabled`**: a disabled custom account is left bare
/// so the resolver falls through to the Anthropic default at spawn
/// time. This is intentional — the user's archived node "remembers"
/// they disabled the account, and silently re-enabling it on the
/// node would be surprising. Re-enabling the account + restart
/// triggers another migration run via
/// `ensure_agent_node_provider_id_custom_accounts_migrated`.
pub(crate) fn migrate_agent_node_provider_id_custom_accounts(
    conn: &Connection,
    accounts: &[crate::preferences::ProviderAccount],
) -> SqlResult<()> {
    // Same table-exists guard as the main migration.
    let table_exists: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='agent_nodes'",
            [],
            |row| row.get::<_, i64>(0).map(|c| c > 0),
        )
        .unwrap_or(false);
    if !table_exists {
        return Ok(());
    }
    // Collect first — `UPDATE ... WHERE provider IN (...)` with
    // a Rust-built IN list keeps the migration a single SQL
    // statement and the bound parameters are bound, not
    // string-interpolated.
    let custom_ids: Vec<String> = accounts
        .iter()
        .filter(|a| a.claude_compatible && a.enabled && !a.id.is_empty() && !a.id.contains(':'))
        .map(|a| a.id.clone())
        .collect();
    if !custom_ids.is_empty() {
        let placeholders = custom_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        // The `NOT IN` whitelist of built-in harness ids uses the shared
        // `BUILTIN_HARNESS_IDS` const so the SQL guard and the wire-shape
        // doc in `agent::provider::ProviderInfo` can't drift apart
        // (issue #583 cleanup — the previous hardcoded list of six
        // literals had no single source of truth).
        let builtin_placeholders = crate::agent::provider::BUILTIN_HARNESS_IDS
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "UPDATE agent_nodes \
                SET provider = 'claude:' || provider \
              WHERE provider NOT LIKE '%:%' \
                AND provider NOT IN ({builtin_placeholders}) \
                AND provider IN ({placeholders})",
        );
        // Bind the whitelist literals first, then the custom account ids —
        // the placeholders appear in the SQL in that order.
        let mut params_vec: Vec<&dyn rusqlite::ToSql> = crate::agent::provider::BUILTIN_HARNESS_IDS
            .iter()
            .map(|s| s as &dyn rusqlite::ToSql)
            .collect();
        params_vec.extend(custom_ids.iter().map(|s| s as &dyn rusqlite::ToSql));
        let rows_custom = conn.execute(&sql, params_vec.as_slice())?;
        if rows_custom > 0 {
            tracing::info!(
                "migrate_agent_node_provider_id_custom_accounts: rewrote {} agent_nodes from custom bare account ids",
                rows_custom
            );
        }
    }

    Ok(())
}

/// Read the immutable launch snapshot separately from the node wire projection.
pub fn set_node_launch_snapshot(
    node_id: i64,
    value: &crate::preferences::spawn_configurations::SpawnConfiguration,
) -> Result<(), DbError> {
    let raw = serde_json::to_string(value)?;
    let db = write_conn();
    db.execute(
        "UPDATE agent_nodes SET spawn_configuration = ?1 WHERE id = ?2 AND provider = ?3",
        params![raw, node_id, value.spawn_option_id],
    )?;
    Ok(())
}

pub fn legacy_launch_nodes() -> SqlResult<Vec<AgentNode>> {
    let db = read_conn()?;
    let mut stmt = db.prepare(&format!("SELECT {AGENT_NODE_COLUMNS} FROM agent_nodes WHERE spawn_configuration IS NULL OR (json_valid(spawn_configuration) AND json_type(spawn_configuration, '$.resolved') IS NULL)"))?;
    let nodes = stmt.query_map([], map_agent_node_row)?.collect();
    nodes
}

pub fn node_spawn_configuration(
    node_id: i64,
    provider: &str,
) -> Result<Option<crate::preferences::spawn_configurations::SpawnConfiguration>, DbError> {
    let db = super::read_conn()?;
    let raw: Option<String> = match db.query_row(
        "SELECT spawn_configuration FROM agent_nodes WHERE id = ?1 AND provider = ?2",
        params![node_id, provider],
        |row| row.get(0),
    ) {
        Ok(value) => value,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let value = raw
        .map(|s| {
            serde_json::from_str::<crate::preferences::spawn_configurations::SpawnConfiguration>(&s)
        })
        .transpose()?;
    Ok(value.filter(|c| c.spawn_option_id == provider))
}

#[cfg(test)]
mod configured_tests {
    use super::*;

    #[test]
    fn configured_inner_persists_snapshot_in_initial_insert() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        let mesh =
            crate::db::create_mesh_inner(&conn, "configured-node-mesh", "/tmp/configured-node")
                .unwrap();
        let snapshot = r#"{"id":"sol","name":"Sol Max","spawn_option_id":"codex","model":"gpt-5.6-sol","effort":"max","extra_args":null}"#;
        let node = create_agent_node_configured_inner(
            &conn,
            NewAgentNode {
                mesh_id: mesh.id,
                name: "configured",
                path: &mesh.path,
                branch: "main",
                env: EnvType::Windows,
                provider: "codex",
                worktree_name: None,
                source_issue: None,
                source_pr: None,
                source_pr_pinned_sha: None,
                use_worktree: true,
                head_repo_owner: None,
                head_repo_clone_url: None,
                worktree_path: None,
                spawn_configuration: Some(snapshot),
            },
        )
        .unwrap();
        let stored: Option<String> = conn
            .query_row(
                "SELECT spawn_configuration FROM agent_nodes WHERE id = ?1",
                params![node.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored.as_deref(), Some(snapshot));
    }
}
