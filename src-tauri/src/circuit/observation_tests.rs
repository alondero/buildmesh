//! Owned-work tests for `circuit::observation::WorkEvidence`: how a harness's
//! background-work registry (Claude Code's Stop hook `background_tasks`) ends
//! the work it reported. Sibling-test layout per
//! `docs/development/rust-conventions.md`.
//!
//! Run with: cd src-tauri && cargo test circuit::observation::owned_work_tests
use super::*;

fn identity() -> ObservationIdentity {
    ObservationIdentity {
        run_id: 1,
        step_id: "work".into(),
        attempt: 2,
        agent_node_id: 9,
        session_incarnation: Some("spawn-2".into()),
        session_id: Some("session".into()),
        turn_id: Some("turn".into()),
        report_revision: None,
    }
}

fn event(fact: ObservedWorkFact, sequence: i64) -> CircuitObservation {
    CircuitObservation {
        identity: identity(),
        source: "claude_native_hook".into(),
        source_id: Some(sequence.to_string()),
        observed_at_ms: sequence,
        authoritative: true,
        fact,
    }
}

fn snapshot(active_work: &[&str], sequence: i64) -> CircuitObservation {
    event(
        ObservedWorkFact::OwnershipSnapshot {
            active_work: active_work.iter().map(|id| (*id).to_owned()).collect(),
        },
        sequence,
    )
}

#[test]
fn a_registry_that_stops_listing_its_work_has_ended_it() {
    let mut state = WorkEvidence::default();
    state.observe(&identity(), &snapshot(&["task:verify", "task:tests"], 1));
    state.observe(&identity(), &snapshot(&["task:tests"], 2));
    assert_eq!(state.children.get("task:verify"), Some(&true));
    assert_eq!(state.children.get("task:tests"), Some(&false));

    // Claude Code opens a turn of its own (`<task-notification>`) when
    // background work finishes. Buildmesh sent no prompt for it, so the turn is
    // reduced-confidence, but it is the same session's registry.
    let mut later = snapshot(&["task:later"], 3);
    later.identity.turn_id = Some("task-notification".into());
    later.authoritative = false;
    // `native_hooks::normalize` expects the hook's own turn.
    assert_eq!(
        state.observe(&later.identity.clone(), &later),
        ObservationDisposition::ReducedConfidence
    );
    assert_eq!(state.children.get("task:tests"), Some(&true));
    assert!(
        !state.children.contains_key("task:later"),
        "reduced-confidence evidence may retire owned work, never add it"
    );
    assert!(state.children.values().all(|terminal| *terminal));
}

#[test]
fn a_registry_from_another_session_retires_nothing() {
    let mut state = WorkEvidence::default();
    state.observe(&identity(), &snapshot(&["task:verify"], 1));
    let mut foreign = snapshot(&[], 2);
    foreign.identity.session_id = Some("other-session".into());
    foreign.authoritative = false;
    state.observe(&identity(), &foreign);
    assert_eq!(state.children.get("task:verify"), Some(&false));
}

#[test]
fn a_registry_does_not_end_work_it_never_listed() {
    let mut state = WorkEvidence::default();
    state.observe(
        &identity(),
        &event(
            ObservedWorkFact::OwnedStarted {
                work_id: "task:subagent".into(),
            },
            1,
        ),
    );
    state.observe(&identity(), &snapshot(&["task:verify"], 2));
    state.observe(&identity(), &snapshot(&[], 3));
    assert_eq!(state.children.get("task:verify"), Some(&true));
    assert_eq!(
        state.children.get("task:subagent"),
        Some(&false),
        "a started child ends only with its own termination receipt"
    );
}

fn owned(fact: fn(String) -> ObservedWorkFact, work_id: &str, sequence: i64) -> CircuitObservation {
    event(fact(work_id.to_owned()), sequence)
}

fn started(work_id: String) -> ObservedWorkFact {
    ObservedWorkFact::OwnedStarted { work_id }
}

fn terminated(work_id: String) -> ObservedWorkFact {
    ObservedWorkFact::OwnedTerminated { work_id }
}

#[test]
fn a_resumed_subagent_reopens_its_work_instead_of_conflicting() {
    let mut state = WorkEvidence::default();
    let reviewer = "task:a0d1cb1e9e20b05d8";
    state.observe(&identity(), &owned(terminated, reviewer, 1));

    assert_eq!(
        state.observe(&identity(), &owned(started, reviewer, 2)),
        ObservationDisposition::Accepted
    );
    assert_eq!(state.children.get(reviewer), Some(&false));

    state.observe(&identity(), &owned(terminated, reviewer, 3));
    assert_eq!(
        state.observe(&identity(), &snapshot(&[reviewer, "task:verify"], 4)),
        ObservationDisposition::Accepted
    );
    assert_eq!(state.children.get(reviewer), Some(&false));

    state.observe(&identity(), &owned(terminated, reviewer, 5));
    state.observe(&identity(), &snapshot(&[], 6));
    assert!(!state.conflicted, "{:?}", state.conflicts);
    assert!(state.conflicts.is_empty());
    assert!(state.children.values().all(|terminal| *terminal));
}

#[test]
fn circuit_foreground_reconciliation_is_revision_scoped_and_preserves_other_obligations() {
    let mut state = WorkEvidence::default();
    state.observe(
        &identity(),
        &event(ObservedWorkFact::ForegroundTerminated, 1),
    );
    state.observe(&identity(), &event(ObservedWorkFact::Working, 2));
    let conflict_id = state.conflicts[0].id.clone();
    state.record_conflict(
        EvidenceConflictKind::Identity,
        &event(ObservedWorkFact::Working, 4),
    );
    state.observe(
        &identity(),
        &event(
            ObservedWorkFact::HumanWaitRequested {
                wait_kind: HumanWaitKind::Permission,
                request_id: "approval".into(),
            },
            5,
        ),
    );
    state = serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();
    let mut reply = event(
        ObservedWorkFact::ForegroundReconciled {
            conflict_id: conflict_id.clone(),
        },
        6,
    );
    reply.authoritative = false;
    assert_eq!(
        state.observe(&identity(), &reply),
        ObservationDisposition::ReducedConfidence
    );
    assert_eq!(state.conflicts.len(), 2);
    reply.authoritative = true;
    reply.source_id = Some("authoritative-recheck".into());
    assert_eq!(
        state.observe(&identity(), &reply),
        ObservationDisposition::Conflicting
    );
    assert_eq!(state.conflicts.len(), 1);
    assert_eq!(state.conflicts[0].kind, EvidenceConflictKind::Identity);
    assert!(state.has_human_wait());
    assert!(!state.completion_verified());
    assert_eq!(
        state.observe(&identity(), &reply),
        ObservationDisposition::Duplicate
    );
    reply.source_id = Some("old-conflict-again".into());
    assert_eq!(
        state.observe(&identity(), &reply),
        ObservationDisposition::Rejected
    );
    let mut legacy = WorkEvidence {
        conflicted: true,
        ..Default::default()
    };
    assert_eq!(
        legacy.observe(&identity(), &reply),
        ObservationDisposition::Rejected
    );
    assert!(legacy.conflicted);
}
