use super::*;
use crate::circuit::evaluator::Classification;
use crate::services::circuit_worker::observe_parity_tests::{spawn, view, Script};
use crate::services::transcript_reader::report_snapshot::ReportReadError;

#[test]
fn circuit_result_file_continue_emits_the_assistant_revision_and_rejects_stale_turns() {
    let directory = tempfile::tempdir().unwrap();
    let result = directory.path().join("publish.result.md");
    let report = "The task still needs one change; continue implementing it.";
    std::fs::write(&result, report).unwrap();
    for kind in [
        CircuitNodeKind::AwaitAgentTurn {
            target_node_id: None,
        },
        CircuitNodeKind::LlmTurnClassifier {
            target_node_id: None,
        },
    ] {
        let mut run = view(kind, RunState::Running, StepStatus::Running, Some(42));
        run.graph.nodes.push(crate::circuit::model::CircuitNode {
            id: "producer".into(),
            kind: spawn(),
        });
        run.graph.edges.push(crate::circuit::model::CircuitEdge {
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
        let native = crate::circuit::test_support::record_report_evidence(
            &mut run,
            "step",
            "The assistant yielded a different summary.",
        );
        let agent = crate::models::AgentNode {
            id: 42,
            status: SessionStatus::Ready,
            cli_session_id: native.owner.session_id.clone(),
            ..Default::default()
        };
        std::fs::remove_file(&result).unwrap();
        std::fs::create_dir(&result).unwrap();
        let candidate = readiness::prepare(
            &run,
            "step",
            &agent,
            Some("100:ready"),
            Ok(native.input_guard.input_stamp.clone()),
            Err(ReportReadError::Unsupported),
        )
        .unwrap()
        .unwrap();
        let Err(blocker) = candidate.with_result_file(&result, &run, run.step("step").unwrap())
        else {
            panic!("directory result must defer");
        };
        let mut source = Script::default();
        source.turn = Some(ClassifiedTurn::deferred(42, blocker));
        let mut deferred = Vec::new();
        observe_gates_with(&run, &mut deferred, &mut source);
        assert_eq!(deferred.len(), 1);
        assert!(advance(&mut run, &deferred[0]).effects.is_empty());
        assert_eq!(run.step("step").unwrap().status, StepStatus::Unverified);
        std::fs::remove_dir(&result).unwrap();
        std::fs::write(&result, report).unwrap();
        let prepare = || {
            readiness::prepare(
                &run,
                "step",
                &agent,
                Some("100:ready"),
                Ok(native.input_guard.input_stamp.clone()),
                Err(ReportReadError::Unsupported),
            )
            .unwrap()
            .unwrap()
            .with_result_file(&result, &run, run.step("step").unwrap())
            .unwrap()
            .unwrap()
        };
        let (bound, missing) = prepare();
        assert!(!missing);
        assert_ne!(bound.binding.report_revision, native.report_revision);
        for (revision, alive, expected) in [
            (
                Some(native.report_revision.clone()),
                true,
                Classification::Continue,
            ),
            (
                Some("newer-assistant-report".into()),
                true,
                Classification::Working,
            ),
            (None, true, Classification::Working),
            (
                Some(native.report_revision.clone()),
                false,
                Classification::Working,
            ),
            (
                Some(bound.binding.report_revision.clone()),
                true,
                Classification::Working,
            ),
        ] {
            let (candidate, missing) = prepare();
            assert!(!missing);
            let classification =
                classify_gate_report(&run, "step", candidate.status, &candidate.output, |query| {
                    let prompt = query.prompt();
                    assert!(prompt.contains(report));
                    Some(Classification::Continue)
                });
            let turn = candidate.into_classified_turn(
                &run,
                "step",
                classification,
                ReviewerReadiness::Reportable,
                Some("100:ready".into()),
                || (revision, alive),
            );
            let mut source = Script::default();
            source.turn = Some(turn);
            let mut events = Vec::new();
            observe_gates_with(&run, &mut events, &mut source);
            if expected == Classification::Continue {
                assert_eq!(events.len(), 2);
                let mut continued = run.clone();
                let effects: Vec<_> = events
                    .iter()
                    .flat_map(|event| advance(&mut continued, event).effects)
                    .collect();
                let can_prompt = matches!(
                    run.graph.node("step").unwrap().kind,
                    CircuitNodeKind::LlmTurnClassifier { .. }
                );
                assert_eq!(
                    effects.iter().any(|effect| matches!(
                        effect,
                        crate::circuit::stepper::Effect::ContinueAgentTurn {
                            target_agent_id: 42,
                            ..
                        }
                    )),
                    can_prompt,
                    "only classifier gates automatically prompt owned agents"
                );
                assert!(continuation_is_current(
                    &continued,
                    "step",
                    42,
                    SessionStatus::Ready,
                    true,
                    Some("100:ready"),
                    Some(&native.report_revision)
                ));
                assert!(!continuation_is_current(
                    &continued,
                    "step",
                    42,
                    SessionStatus::Ready,
                    true,
                    Some("100:ready"),
                    Some(&bound.binding.report_revision)
                ));
                assert!(matches!(&events[0], CircuitEvent::ContinuationObserved {
                    node_id, attempt: 1, stamp, revision, input_stamp,
                } if node_id == "step" && stamp == "100:ready"
                    && revision == &native.report_revision
                    && input_stamp == &native.input_guard.input_stamp));
            } else {
                assert_eq!(events.len(), 1, "stale or dead turns cannot continue");
            }
            assert!(
                matches!(events.last().unwrap(), CircuitEvent::TurnClassified {
                node_id, classification: Some(value), output: Some(output), binding: Some(binding),
            } if node_id == "step" && *value == expected && output == report
                && binding.report_revision == bound.binding.report_revision)
            );
        }
    }
}

fn snap_decision() -> crate::circuit::observation::ClassifierDecision {
    crate::circuit::observation::ClassifierDecision {
        backend: crate::circuit::observation::ClassifierBackendKind::Snap,
        selection: "snap".into(),
        model: Some("subq-snap-1.3".into()),
        probability_per_mille: Some(904),
        latency_ms: 187,
    }
}

fn plain_classifier_gate() -> RunView {
    view(
        CircuitNodeKind::LlmTurnClassifier {
            target_node_id: None,
        },
        RunState::Running,
        StepStatus::Running,
        Some(42),
    )
}

#[test]
fn a_model_classified_gate_returns_the_decision_that_classified_it() {
    use crate::circuit::classifier_questions::QuestionKind;
    let run = plain_classifier_gate();
    let mut asked = Vec::new();
    let decided = decide_gate_report(
        &run,
        "step",
        SessionStatus::Ready,
        "Implemented and verified.",
        |query| {
            asked.push((query.kind, query.report.to_string()));
            Some(crate::circuit::classifier::Decided {
                verdict: Classification::Completed,
                decision: snap_decision(),
            })
        },
    );
    assert_eq!(
        asked,
        vec![(QuestionKind::Turn, "Implemented and verified.".to_string())]
    );
    assert_eq!(
        decided,
        (Some(Classification::Completed), Some(snap_decision()))
    );
}

#[test]
fn a_failed_classification_carries_no_decision() {
    let run = plain_classifier_gate();
    assert_eq!(
        decide_gate_report(&run, "step", SessionStatus::Ready, "Done.", |_| None),
        (None, None)
    );
}

#[test]
fn a_spawn_hand_off_settles_without_asking_or_recording_a_classifier() {
    let mut run = plain_classifier_gate();
    run.graph.nodes.push(crate::circuit::model::CircuitNode {
        id: "producer".into(),
        kind: spawn(),
    });
    run.graph.edges.push(crate::circuit::model::CircuitEdge {
        from: "producer".into(),
        to: "step".into(),
        condition: Default::default(),
    });
    let decided = decide_gate_report(
        &run,
        "producer",
        SessionStatus::Ready,
        "Spawned the reviewer.",
        |_| panic!("a spawn hand-off never asks the classifier"),
    );
    assert_eq!(decided, (Some(Classification::Completed), None));
}
