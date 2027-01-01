//! Literal event snapshot captured before the observer modules were extracted.
//! The scripted source runs the production fan-out, rather than a copy of it.
use super::observation::{
    observe_agent_projection_with, observe_with, Observations, WaitObservation, ACTIVE_WAIT_MS,
    YIELDED_WAIT_MS,
};
use super::turn_classify::{ClassifiedTurn, MissingResult};
use super::*;
use crate::circuit::context::CircuitContext;
use crate::circuit::evaluator::Classification;
use crate::circuit::model::{
    CircuitEdge, CircuitNode, EdgeCondition, GithubActionKind, CIRCUIT_GRAPH_VERSION,
};
use crate::circuit::observation::CircuitObservationBlocker;

#[derive(Default)]
pub(super) struct Script {
    pub(super) live_run: Option<i64>,
    /// The profile the scripted source classifies against.
    ///
    /// `None` means no profile is known: the classifier read fails, which is
    /// what the ambient path had before a profile was installed (issue #1482).
    pub(super) store: Option<crate::preferences::PreferencesStore>,
    native: Vec<CircuitEvent>,
    clock_reads: usize,
    status: Option<SessionStatus>,
    lookup_error: bool,
    ack: Option<bool>,
    alive: bool,
    undispatched: bool,
    prompt_blocker: Option<CircuitObservationBlocker>,
    merged: Option<i64>,
    pub(super) turn: Option<ClassifiedTurn>,
    observed: bool,
    approvals: Vec<String>,
    pub(super) calls: Vec<&'static str>,
}

impl Script {
    /// The scripted source, classifying through `store`.
    ///
    /// The live source classifies against the profile it observes, so the
    /// scripted double reaches the same store-scoped classifier rather than
    /// the ambient one (issue #1482).
    pub(super) fn with_store(store: crate::preferences::PreferencesStore) -> Self {
        Script {
            store: Some(store),
            ..Default::default()
        }
    }
}

impl Observations for Script {
    fn native_events(&mut self, _: &RunView) -> Vec<CircuitEvent> {
        self.calls.push("native");
        std::mem::take(&mut self.native)
    }
    fn agent(&mut self, id: i64) -> db::SqlResult<crate::models::AgentNode> {
        self.calls.push("agent");
        if self.lookup_error {
            return Err(rusqlite::Error::InvalidQuery);
        }
        self.status
            .map(|status| crate::models::AgentNode {
                id,
                status,
                ..Default::default()
            })
            .ok_or(rusqlite::Error::QueryReturnedNoRows)
    }
    fn project_agent(
        &mut self,
        view: &RunView,
        step: &StepView,
        agent: &crate::models::AgentNode,
        events: &mut Vec<CircuitEvent>,
    ) {
        self.calls.push("projection");
        observe_agent_projection_with(
            view,
            step,
            agent,
            db::agent_node::AgentStatusObservation {
                status: agent.status,
                session_incarnation: None,
                session_id: None,
                observed_at_ms: 100,
                source_revision: "status:1".into(),
            },
            || self.alive,
            events,
        );
    }
    fn pull(
        &mut self,
        _: &RunView,
        _: &StepView,
        _: &crate::models::AgentNode,
    ) -> Option<CircuitEvent> {
        None
    }
    fn error_tail(&mut self, _: i64) -> String {
        "process failed".into()
    }
    fn has_github_target(&mut self, _: &RunView, _: &StepView) -> bool {
        true
    }
    fn prompt_acknowledged(&mut self, _: &RunView, _: &StepView) -> db::SqlResult<bool> {
        self.calls.push("ack");
        self.ack.ok_or(rusqlite::Error::InvalidQuery)
    }
    fn prompt_undispatched(&mut self, _: &RunView, _: &StepView) -> db::SqlResult<bool> {
        Ok(self.undispatched)
    }
    fn prompt_blocker(&mut self, _: i64) -> Option<CircuitObservationBlocker> {
        self.prompt_blocker.clone()
    }
    fn merged_pull_request(&mut self, _: &RunView, _: &StepView) -> Option<i64> {
        self.merged
    }
    fn alive(&mut self, _: i64) -> bool {
        self.alive
    }
    fn classify(&mut self, view: &RunView, step: &StepView) -> Option<ClassifiedTurn> {
        self.calls.push("classify");
        if let Some(run_id) = self.live_run {
            let active = super::tests::active_run(run_id);
            match &self.store {
                Some(store) => {
                    self.calls.push("classify:store");
                    super::turn_classify::classify_step_turn_from(
                        store,
                        &active,
                        view,
                        &step.node_id,
                    )
                }
                None => {
                    self.calls.push("classify:ambient");
                    super::turn_classify::classify_step_turn(&active, view, &step.node_id)
                }
            }
        } else {
            self.turn.take()
        }
    }
    fn verify(
        &mut self,
        _: &RunView,
        _: &StepView,
        _: &str,
    ) -> Option<crate::circuit::verification_report::VerificationReport> {
        self.calls.push("verify");
        Some(crate::circuit::verification_report::VerificationReport {
            step_id: "step".into(),
            attempt: 1,
            verdict: crate::circuit::verification_report::VerificationVerdict::Passed,
            command: "check".into(),
            reason: None,
            directory: None,
            commit: None,
            uncommitted_changes: None,
            exit_code: Some(0),
            output_tail: String::new(),
            output_truncated: false,
        })
    }
    fn blocked(&mut self, _: i64, _: i64) {
        self.calls.push("blocked");
    }
    fn approvals(&mut self, _: i64) -> Vec<String> {
        std::mem::take(&mut self.approvals)
    }
    fn capacity(&mut self) -> CircuitEvent {
        self.calls.push("capacity");
        CircuitEvent::Tick(crate::circuit::stepper::Capacity {
            agent_free_slots: 2,
        })
    }
    fn now_ms(&mut self) -> i64 {
        self.clock_reads += 1;
        500
    }
    fn wait(&mut self, _: &RunView, _: &StepView, _: i64) -> Option<WaitObservation> {
        self.calls.push("wait");
        Some(WaitObservation {
            progress: self.observed.then(|| "report:1".into()),
            observed: self.observed,
            yielded: true,
            yielded_budget_ms: YIELDED_WAIT_MS,
            active_budget_ms: ACTIVE_WAIT_MS,
            stalled_task_id: None,
            fence: None,
        })
    }
}

pub(super) fn view(
    kind: CircuitNodeKind,
    state: RunState,
    status: StepStatus,
    attached: Option<i64>,
) -> RunView {
    RunView {
        run_id: 1876,
        state,
        context: CircuitContext::default(),
        graph: CircuitGraph {
            version: CIRCUIT_GRAPH_VERSION,
            blueprint: None,
            nodes: vec![CircuitNode {
                id: "step".into(),
                kind,
            }],
            edges: vec![],
        },
        steps: vec![StepView {
            node_id: "step".into(),
            status,
            attempt: 1,
            agent_node_id: attached,
            outcome: None,
            error: None,
        }],
    }
}

pub(super) fn spawn() -> CircuitNodeKind {
    CircuitNodeKind::SpawnAgentNode {
        prompt: "do work".into(),
        name: None,
        provider: None,
        model: None,
        effort: None,
        extra_args: None,
        timeout_seconds: Some(7),
    }
}

fn turn(classification: Option<Classification>, parked: bool) -> ClassifiedTurn {
    ClassifiedTurn {
        classifier_error: classification
            .is_none()
            .then(|| "classifier offline".into()),
        observation_blocker: None,
        binding: None,
        agent_node_id: 42,
        classification,
        output: "review report".into(),
        continuation: None,
        waiting_for_a_finished_turn: parked,
        missing_result: None,
    }
}

#[test]
fn scripted_observe_event_parity() {
    let mut scenarios = Vec::new();
    scenarios.push((
        "pending",
        view(spawn(), RunState::Pending, StepStatus::Queued, None),
        Script::default(),
    ));
    scenarios.push((
        "uncertain spawn",
        view(spawn(), RunState::Running, StepStatus::Running, None),
        Script::default(),
    ));
    for (name, status, lookup_error) in [
        ("missing agent", None, false),
        ("lookup failure", None, true),
        ("lost agent", Some(SessionStatus::Lost), false),
        ("failed agent", Some(SessionStatus::Error), false),
        ("working agent", Some(SessionStatus::Running), false),
    ] {
        scenarios.push((
            name,
            view(spawn(), RunState::Running, StepStatus::Running, Some(42)),
            Script {
                status,
                lookup_error,
                ..Default::default()
            },
        ));
    }
    for (name, ack) in [
        ("acknowledged prompt", Some(true)),
        ("uncertain prompt", Some(false)),
        ("ack lookup failure", None),
    ] {
        let mut run = view(
            CircuitNodeKind::InjectPty {
                target_node_id: Some("$source".into()),
                prompt: "feedback".into(),
            },
            RunState::Running,
            StepStatus::Running,
            None,
        );
        run.context.set("source.agent_id", "42");
        run.context.set("node.step.prompt_delivery.1", "intent");
        scenarios.push((
            name,
            run,
            Script {
                ack,
                status: Some(SessionStatus::Ready),
                alive: true,
                observed: true,
                ..Default::default()
            },
        ));
    }
    for (name, verdict, parked) in [
        ("mid-work reviewer", Some(Classification::Working), true),
        ("needs input", Some(Classification::Blocked), false),
        ("classifier outage", None, false),
    ] {
        scenarios.push((
            name,
            view(
                CircuitNodeKind::ReviewVerdict {
                    target_node_id: Some("$source".into()),
                },
                RunState::Running,
                StepStatus::Running,
                Some(42),
            ),
            Script {
                status: Some(SessionStatus::AwaitingInput),
                observed: true,
                turn: Some(turn(verdict, parked)),
                ..Default::default()
            },
        ));
    }
    let mut continuation = view(spawn(), RunState::Running, StepStatus::Running, Some(42));
    continuation
        .context
        .set("node.step.continuation.attempt", "1");
    continuation
        .context
        .set("node.step.continuation.delivery", "claimed");
    scenarios.push((
        "uncertain continuation",
        continuation.clone(),
        Script::default(),
    ));
    continuation
        .context
        .set("node.step.continuation.delivery", "pending");
    scenarios.push(("retry continuation", continuation, Script::default()));
    let mut approval = view(
        CircuitNodeKind::CollaboratorCheck {
            require_approval: true,
        },
        RunState::Running,
        StepStatus::Blocked,
        None,
    );
    approval.context.set("autopilot.collaborator_gate", "auto");
    scenarios.push((
        "approvals",
        approval,
        Script {
            approvals: vec!["queued-approval".into()],
            ..Default::default()
        },
    ));
    scenarios.push((
        "verification",
        view(
            CircuitNodeKind::DeterministicVerification {
                command: "check".into(),
                target_node_id: None,
                timeout_seconds: None,
            },
            RunState::Running,
            StepStatus::Running,
            None,
        ),
        Script::default(),
    ));
    scenarios.push((
        "remote recheck",
        view(
            CircuitNodeKind::GithubAction {
                action: GithubActionKind::OpenPr,
                label: None,
                comment: None,
                open_pr_policy: None,
            },
            RunState::Running,
            StepStatus::Unverified,
            None,
        ),
        Script::default(),
    ));
    let mut cleanup = view(
        CircuitNodeKind::CloseAgentNode {
            target_node_id: Some("spawn".into()),
        },
        RunState::Running,
        StepStatus::Completed,
        None,
    );
    cleanup.graph.nodes.push(CircuitNode {
        id: "spawn".into(),
        kind: spawn(),
    });
    cleanup.graph.edges.push(CircuitEdge {
        from: "spawn".into(),
        to: "step".into(),
        condition: EdgeCondition::Always,
    });
    cleanup.steps.push(StepView {
        node_id: "spawn".into(),
        status: StepStatus::Completed,
        attempt: 1,
        agent_node_id: Some(42),
        outcome: None,
        error: None,
    });
    scenarios.push(("cleanup failure retry", cleanup.clone(), Script::default()));
    cleanup.steps[1].agent_node_id = None;
    scenarios.push(("cleanup acknowledged", cleanup, Script::default()));
    scenarios.push((
        "paused",
        view(spawn(), RunState::Paused, StepStatus::Running, Some(42)),
        Script {
            status: Some(SessionStatus::Running),
            ..Default::default()
        },
    ));
    scenarios.push((
        "cancelled",
        view(
            spawn(),
            RunState::Cancelled,
            StepStatus::Cancelled,
            Some(42),
        ),
        Script::default(),
    ));

    let mut snapshot = String::new();
    for (name, run, mut script) in scenarios {
        let events = observe_with(&run, &mut script);
        snapshot.push_str(&format!(
            "{name}\n{events:#?}\ncalls: {:?}\n\n",
            script.calls
        ));
    }
    assert_eq!(snapshot.trim(), include_str!("observe_parity.snap").trim());
}

/// The scripted source classifies through the store it is given.
///
/// The live source classifies against the profile it observes, so the scripted
/// double has to reach the same store-scoped classifier rather than the
/// ambient one (issue #1482). Without a store it keeps the ambient path, so
/// the two degrade the same way they did before a profile was known.
#[test]
fn the_scripted_source_classifies_against_the_store_it_is_given() {
    let _db = crate::db::test_support::isolated();
    let directory = tempfile::TempDir::new().expect("a scratch profile directory");
    let store = crate::preferences::PreferencesStore::new(directory.path().join("app-data"));
    let run = view(spawn(), RunState::Running, StepStatus::Running, Some(42));

    let mut scoped = Script::with_store(store);
    scoped.live_run = Some(1);
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&run, &mut events, &mut scoped);
    assert!(
        scoped.calls.contains(&"classify:store"),
        "the scripted source must classify through the store it was given: {:?}",
        scoped.calls
    );

    let mut ambient = Script {
        live_run: Some(1),
        ..Default::default()
    };
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&run, &mut events, &mut ambient);
    assert!(
        ambient.calls.contains(&"classify:ambient"),
        "without a store the scripted source keeps the ambient classifier: {:?}",
        ambient.calls
    );
}

#[test]
fn wait_clock_is_read_only_for_running_runs() {
    for state in [
        RunState::Pending,
        RunState::Paused,
        RunState::Cancelled,
        RunState::Running,
    ] {
        let run = view(spawn(), state, StepStatus::Queued, None);
        let mut script = Script::default();
        observe_with(&run, &mut script);
        assert_eq!(script.clock_reads, usize::from(state == RunState::Running));
    }
}

#[test]
fn native_receipts_precede_trigger_and_capacity_events() {
    let run = view(spawn(), RunState::Pending, StepStatus::Queued, None);
    let mut script = Script {
        native: vec![CircuitEvent::Paused],
        ..Default::default()
    };
    let events = observe_with(&run, &mut script);
    assert_eq!(events.len(), 3);
    assert!(matches!(
        &events[..],
        [
            CircuitEvent::Paused,
            CircuitEvent::Triggered,
            CircuitEvent::Tick(_)
        ]
    ));
}

#[test]
fn a_finished_turn_missing_its_result_file_is_reminded_and_never_classified() {
    let mut view = view(
        CircuitNodeKind::LlmTurnClassifier {
            target_node_id: None,
        },
        RunState::Running,
        StepStatus::Running,
        Some(42),
    );
    // The classifier's step is reminded through the spawn that owns the agent.
    view.graph.nodes.push(CircuitNode {
        id: "work".into(),
        kind: spawn(),
    });
    view.graph.edges.push(CircuitEdge {
        from: "work".into(),
        to: "step".into(),
        condition: EdgeCondition::default(),
    });
    view.steps.push(StepView {
        node_id: "work".into(),
        status: StepStatus::Completed,
        agent_node_id: Some(42),
        attempt: 1,
        outcome: None,
        error: None,
    });
    let owed = |turn_missing: Option<MissingResult>| ClassifiedTurn {
        classifier_error: None,
        observation_blocker: None,
        binding: None,
        agent_node_id: 42,
        classification: None,
        output: "transcript report".into(),
        continuation: None,
        waiting_for_a_finished_turn: false,
        missing_result: turn_missing,
    };
    let missing = || MissingResult {
        path_for_agent: "C:/runs/result.md".into(),
        stamp: "100:yield".into(),
        revision: "report-1".into(),
        input_stamp: "1:0".into(),
    };

    let mut script = Script {
        turn: Some(owed(Some(missing()))),
        ..Default::default()
    };
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&view, &mut events, &mut script);
    assert_eq!(events.len(), 1, "only the reminder is observed");
    assert!(matches!(
        &events[0],
        CircuitEvent::ResultFileMissing {
            node_id,
            attempt: 1,
            result_path,
            stamp,
            revision,
            input_stamp,
        } if node_id == "step"
            && result_path == "C:/runs/result.md"
            && stamp == "100:yield"
            && revision == "report-1"
            && input_stamp == "1:0"
    ));
    assert!(
        !script.calls.contains(&"blocked"),
        "a first reminder raises no attention"
    );

    // Two reminders are spent for this attempt. The report revision is the
    // same as the last reminder, but this is a new turn (new lifecycle stamp)
    // that still lacks the file: the step is exhausted, so the agent is marked
    // for attention exactly once.
    view.context.set("node.step.result_reminders.1", "2");
    view.context
        .set("node.step.result_reminder_revision", "report-1");
    view.context
        .set("node.step.result_reminder_stamp", "100:earlier-turn");
    let mut script = Script {
        turn: Some(owed(Some(missing()))),
        ..Default::default()
    };
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&view, &mut events, &mut script);
    assert_eq!(script.calls.iter().filter(|c| **c == "blocked").count(), 1);
    assert!(matches!(
        events.as_slice(),
        [CircuitEvent::ResultFileMissing { .. }]
    ));

    // The same observation (revision and stamp) already answered is not
    // raised again.
    view.context
        .set("node.step.result_reminder_stamp", "100:yield");
    let mut script = Script {
        turn: Some(owed(Some(missing()))),
        ..Default::default()
    };
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&view, &mut events, &mut script);
    assert!(!script.calls.contains(&"blocked"));
}

#[test]
fn unreadable_result_defers_without_reminding_then_recovers_from_the_written_report() {
    use super::readiness;
    use super::turn_classify::observe_gates_with;
    use crate::services::transcript_reader::report_snapshot::ReportReadError;

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("result.md");
    std::fs::create_dir(&path).unwrap();
    let mut run = view(
        CircuitNodeKind::AwaitAgentTurn {
            target_node_id: None,
        },
        RunState::Running,
        StepStatus::Running,
        Some(42),
    );
    run.graph.nodes.push(CircuitNode {
        id: "producer".into(),
        kind: spawn(),
    });
    run.graph.edges.push(CircuitEdge {
        from: "producer".into(),
        to: "step".into(),
        condition: Default::default(),
    });
    run.steps.push(StepView {
        node_id: "producer".into(),
        status: StepStatus::Completed,
        attempt: 1,
        agent_node_id: Some(42),
        outcome: None,
        error: None,
    });
    run.graph.nodes.push(CircuitNode {
        id: "done".into(),
        kind: CircuitNodeKind::Notify {
            message: "done".into(),
        },
    });
    run.graph.edges.push(CircuitEdge {
        from: "step".into(),
        to: "done".into(),
        condition: EdgeCondition::OnOutcome(crate::circuit::model::StepOutcome::Completed),
    });
    let native = crate::circuit::test_support::record_report_evidence(
        &mut run,
        "step",
        "A shorter transcript summary",
    );
    let agent = crate::models::AgentNode {
        id: 42,
        status: SessionStatus::Ready,
        cli_session_id: native.owner.session_id.clone(),
        ..Default::default()
    };
    let prepare = |run: &RunView| {
        readiness::prepare(
            run,
            "step",
            &agent,
            Some("100:ready"),
            Ok(native.input_guard.input_stamp.clone()),
            Err(ReportReadError::Unsupported),
        )
        .unwrap()
        .unwrap()
    };
    for probe in 1..=3 {
        let Err(blocker) = prepare(&run).with_result_file(&path, &run, run.step("step").unwrap())
        else {
            panic!("an unreadable result must defer observation");
        };
        let mut script = Script {
            turn: Some(ClassifiedTurn::deferred(42, blocker)),
            ..Default::default()
        };
        let mut events = Vec::new();
        observe_gates_with(&run, &mut events, &mut script);
        assert!(
            matches!(events.as_slice(), [CircuitEvent::ObservationDeferred {
            node_id, attempt: 1, agent_node_id: 42,
            blocker: CircuitObservationBlocker::ResultFileUnavailable { .. },
        }] if node_id == "step")
        );
        let transition = advance(&mut run, &events[0]);
        assert!(transition.effects.is_empty());
        assert_eq!(run.step("step").unwrap().status, StepStatus::Unverified);
        assert_eq!(run.context.get("node.step.result_reminders.1"), None);
        assert_eq!(script.calls.contains(&"blocked"), probe == 3);
    }
    std::fs::remove_dir(&path).unwrap();
    let report = "Full completed result\nBUILDMESH_HANDOFF_V1: READY\n";
    std::fs::write(&path, report).unwrap();
    let (candidate, missing) = prepare(&run)
        .with_result_file(&path, &run, run.step("step").unwrap())
        .unwrap()
        .unwrap();
    assert!(!missing);
    advance(
        &mut run,
        &CircuitEvent::TurnClassified {
            node_id: "step".into(),
            classification: Some(Classification::Completed),
            output: Some(candidate.output),
            binding: Some(candidate.binding),
        },
    );
    assert_eq!(run.step("step").unwrap().status, StepStatus::Completed);
    assert_eq!(run.context.get("node.producer.output"), Some(report));
    assert_eq!(run.context.get("node.step.result_reminders.1"), None);
}

/// The gate pass is what settles a hook-reported ownership gap: a hook
/// receipt is consumed once, so on every poll the pass asks whether the stored
/// evidence settles the step and, if so, says so. A step a previous release
/// parked on the gap is released; a step parked for another reason is not.
#[test]
fn the_gate_pass_settles_a_stored_hook_ownership_gap_and_nothing_else() {
    use crate::circuit::observation::{
        CircuitObservation, ObservationIdentity, ObservedWorkFact, WorkEvidence,
    };
    let gap = crate::circuit::strategy::for_stored("agy")
        .hooks()
        .and_then(|hooks| hooks.ownership_gap)
        .expect("Antigravity declares an ownership gap");
    let identity = ObservationIdentity {
        run_id: 1876,
        step_id: "step".into(),
        attempt: 1,
        agent_node_id: 42,
        session_incarnation: Some("7".into()),
        session_id: Some("session".into()),
        turn_id: None,
        report_revision: None,
    };
    let mut evidence = WorkEvidence::default();
    evidence.observe(
        &identity,
        &CircuitObservation {
            identity: identity.clone(),
            source: "agy_native_hook".into(),
            source_id: Some("agy-stop".into()),
            observed_at_ms: 10,
            authoritative: false,
            fact: ObservedWorkFact::OwnershipUnavailable { reason: gap.into() },
        },
    );
    let parked = |error: &str| {
        let mut run = view(spawn(), RunState::Running, StepStatus::Unverified, Some(42));
        run.steps[0].error = Some(error.into());
        run.context.set(
            "node.step.evidence.1",
            serde_json::to_string(&evidence).unwrap(),
        );
        run
    };
    let settles = |run: &RunView| {
        let mut events = Vec::new();
        super::turn_classify::observe_gates_with(run, &mut events, &mut Script::default());
        events.iter().any(|event| {
            matches!(event, CircuitEvent::OwnershipGapHeld { node_id, attempt: 1 } if node_id == "step")
        })
    };

    let mut run = parked(gap);
    assert!(settles(&run), "a step parked on the stored gap is settled");
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&run, &mut events, &mut Script::default());
    for event in &events {
        advance(&mut run, event);
    }
    assert_eq!(run.steps[0].status, StepStatus::Running);
    assert!(!settles(&run), "and then left alone");

    assert!(
        !settles(&parked("Prompt delivery is unverified: no echo")),
        "an unrelated checkpoint is not settled by the gap"
    );
}

/// A recheck the stored gap cannot resolve restores its checkpoint, leaving
/// the step Unverified with a continuation that was decided but never sent.
/// Only a Running step can send it, so the gate pass must not schedule the
/// retry (the stepper would refuse it) and must not skip the turn for it:
/// later evidence is still examined.
#[test]
fn a_restored_checkpoint_with_a_pending_continuation_is_still_examined() {
    use crate::circuit::observation::{
        CircuitObservation, ObservationIdentity, ObservedWorkFact, WorkEvidence,
    };
    let gap = crate::circuit::strategy::for_stored("agy")
        .hooks()
        .and_then(|hooks| hooks.ownership_gap)
        .expect("Antigravity declares an ownership gap");
    let identity = ObservationIdentity {
        run_id: 1876,
        step_id: "step".into(),
        attempt: 1,
        agent_node_id: 42,
        session_incarnation: Some("7".into()),
        session_id: Some("session".into()),
        turn_id: None,
        report_revision: None,
    };
    let mut evidence = WorkEvidence::default();
    evidence.observe(
        &identity,
        &CircuitObservation {
            identity: identity.clone(),
            source: "agy_native_hook".into(),
            source_id: Some("agy-stop".into()),
            observed_at_ms: 10,
            authoritative: false,
            fact: ObservedWorkFact::OwnershipUnavailable { reason: gap.into() },
        },
    );
    let delivery = "Prompt delivery is unverified: no echo";
    // As the operator Recheck leaves it.
    let mut run = view(spawn(), RunState::Running, StepStatus::Running, Some(42));
    run.context.set(
        "node.step.evidence.1",
        serde_json::to_string(&evidence).unwrap(),
    );
    run.context.set("node.step.recheck_only", "1");
    run.context.set("node.step.recheck_checkpoint", delivery);
    run.context.set("node.step.continuation.attempt", "1");
    run.context
        .set("node.step.continuation.delivery", "pending");

    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&run, &mut events, &mut Script::default());
    for event in &events {
        advance(&mut run, event);
    }
    assert_eq!(run.steps[0].status, StepStatus::Unverified);
    assert!(run.steps[0].error.as_deref().unwrap().contains(delivery));
    assert_eq!(run.context.get("node.step.recheck_only"), Some("0"));
    assert_eq!(
        run.context.get("node.step.continuation.delivery"),
        Some("pending")
    );

    // A later poll brings a new report verdict.
    let mut script = Script {
        turn: Some(turn(Some(Classification::Completed), false)),
        ..Default::default()
    };
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&run, &mut events, &mut script);
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, CircuitEvent::ContinuationRetry { .. })),
        "an Unverified step cannot send the continuation: {events:?}"
    );
    assert!(script.calls.contains(&"classify"), "the turn is examined");
    assert!(
        events
            .iter()
            .any(|event| matches!(event, CircuitEvent::TurnClassified { node_id, .. } if node_id == "step")),
        "the new verdict reaches the stepper: {events:?}"
    );

    // Once the step is Running again, the never-sent continuation is retried.
    run.steps[0].status = StepStatus::Running;
    run.steps[0].error = None;
    let mut script = Script::default();
    let mut events = Vec::new();
    super::turn_classify::observe_gates_with(&run, &mut events, &mut script);
    assert!(events
        .iter()
        .any(|event| matches!(event, CircuitEvent::ContinuationRetry { .. })));
    assert!(!script.calls.contains(&"classify"));
}

fn owed_prompt(status: StepStatus) -> RunView {
    let mut run = view(
        CircuitNodeKind::InjectPty {
            target_node_id: Some("$source".into()),
            prompt: "merge it".into(),
        },
        RunState::Running,
        status,
        None,
    );
    run.context.set("source.agent_id", "42");
    run
}

fn live_source(status: SessionStatus) -> Script {
    Script {
        status: Some(status),
        alive: true,
        observed: true,
        ack: Some(false),
        ..Default::default()
    }
}

fn is_ready(events: &[CircuitEvent]) -> bool {
    events
        .iter()
        .any(|event| matches!(event, CircuitEvent::AgentReady { .. }))
}

#[test]
fn a_prompt_waits_for_the_input_box_and_is_sent_once_it_is_clear_and_the_agent_is_idle() {
    let mut run = owed_prompt(StepStatus::Running);
    let mut drafted = live_source(SessionStatus::Ready);
    drafted.prompt_blocker = Some(CircuitObservationBlocker::InputDraft);
    let events = observe_with(&run, &mut drafted);
    assert!(!is_ready(&events), "{events:?}");
    for event in &events {
        crate::circuit::stepper::advance(&mut run, event);
    }
    assert_eq!(run.steps[0].status, StepStatus::Unverified);
    assert_eq!(
        run.steps[0].error,
        Some(CircuitObservationBlocker::InputDraft.message())
    );

    let busy = observe_with(&run, &mut live_source(SessionStatus::Running));
    assert!(!is_ready(&busy), "the submitted draft started a turn");

    let clear = observe_with(&run, &mut live_source(SessionStatus::Ready));
    assert!(is_ready(&clear), "{clear:?}");
    let sent: Vec<_> = clear
        .iter()
        .flat_map(|event| crate::circuit::stepper::advance(&mut run, event).effects)
        .collect();
    assert!(
        matches!(
            sent.as_slice(),
            [crate::circuit::stepper::Effect::InjectPty { .. }]
        ),
        "{sent:?}"
    );
    assert_eq!(run.steps[0].status, StepStatus::Running);
}

#[test]
fn a_prompt_parked_for_another_reason_is_not_sent_when_the_box_is_clear() {
    let mut run = owed_prompt(StepStatus::Unverified);
    run.steps[0].error = Some("Merge approval evidence is missing".into());
    let events = observe_with(&run, &mut live_source(SessionStatus::Ready));
    assert!(!is_ready(&events), "{events:?}");
}

#[test]
fn a_prompt_that_was_never_dispatched_is_released_instead_of_called_uncertain() {
    let mut run = owed_prompt(StepStatus::Running);
    run.context.set("node.step.prompt_delivery.1", "intent");
    let mut source = live_source(SessionStatus::Ready);
    source.undispatched = true;
    let events = observe_with(&run, &mut source);
    assert!(
        events.iter().any(|event| matches!(
            event,
            CircuitEvent::PromptReleased { node_id, attempt: 1 } if node_id == "step"
        )),
        "{events:?}"
    );
    assert!(!events
        .iter()
        .any(|event| matches!(event, CircuitEvent::EffectUncertain { .. })));
}

#[test]
fn a_parked_merge_hand_off_reports_a_merged_pull_request() {
    let mut run = owed_prompt(StepStatus::Unverified);
    run.context.set("node.step.prompt_delivery.1", "intent");
    let mut source = live_source(SessionStatus::Ready);
    source.merged = Some(44);
    let events = observe_with(&run, &mut source);
    assert!(
        events.iter().any(|event| matches!(
            event,
            CircuitEvent::PullRequestMerged {
                attempt: 1,
                number: 44,
                ..
            }
        )),
        "{events:?}"
    );
}

#[test]
fn unfinished_background_work_is_overdue_only_after_thirty_silent_minutes() {
    use super::observation::background_work_overdue;
    use CircuitObservationBlocker::{HumanResponseRequired, KnownWorkOutstanding};
    const MINUTES_30: i64 = 30 * 60_000;
    let quiet = Some(MINUTES_30 as u128);
    let waiting = Some(&KnownWorkOutstanding);
    for status in [SessionStatus::Running, SessionStatus::Ready] {
        assert!(background_work_overdue(status, waiting, MINUTES_30, quiet));
        assert!(!background_work_overdue(
            status,
            waiting,
            MINUTES_30 - 1,
            quiet
        ));
        assert!(!background_work_overdue(
            status,
            waiting,
            MINUTES_30,
            Some(MINUTES_30 as u128 - 1)
        ));
        assert!(!background_work_overdue(status, waiting, MINUTES_30, None));
        assert!(!background_work_overdue(status, None, MINUTES_30, quiet));
        assert!(!background_work_overdue(
            status,
            Some(&HumanResponseRequired),
            MINUTES_30,
            quiet
        ));
    }
    assert!(!background_work_overdue(
        SessionStatus::AwaitingInput,
        waiting,
        MINUTES_30,
        quiet
    ));
}

#[test]
fn a_held_prompt_waits_out_a_permission_request_and_then_goes() {
    let mut run = owed_prompt(StepStatus::Running);
    let mut drafted = live_source(SessionStatus::Ready);
    drafted.prompt_blocker = Some(CircuitObservationBlocker::InputDraft);
    for event in observe_with(&run, &mut drafted) {
        crate::circuit::stepper::advance(&mut run, &event);
    }
    let mut asking = live_source(SessionStatus::AwaitingInput);
    asking.prompt_blocker = Some(CircuitObservationBlocker::HumanResponseRequired);
    let events = observe_with(&run, &mut asking);
    assert!(!is_ready(&events), "{events:?}");
    for event in events {
        crate::circuit::stepper::advance(&mut run, &event);
    }
    assert_eq!(
        run.steps[0].error,
        Some(CircuitObservationBlocker::HumanResponseRequired.message())
    );
    assert!(is_ready(&observe_with(
        &run,
        &mut live_source(SessionStatus::Ready)
    )));
}
