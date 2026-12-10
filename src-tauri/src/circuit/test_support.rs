//! Synthetic authoritative adapter facts for graph-routing tests. Negative
//! evidence tests call `advance` directly and must not use this fixture.

use super::model::{CircuitEdge, CircuitGraph, CircuitNode, CircuitNodeKind, EdgeCondition};
use super::observation::{CircuitObservation, ObservationIdentity, ObservedWorkFact, WorkEvidence};
use super::stepper::{
    advance, CircuitEvent, ClassificationBinding, ObservationInputFence, RunView, Transition,
};

pub(crate) fn advance_with_report_evidence(run: &mut RunView, event: &CircuitEvent) -> Transition {
    let event = bind_report_evidence(run, event);
    advance(run, &event)
}

pub(crate) fn bind_report_evidence(run: &mut RunView, event: &CircuitEvent) -> CircuitEvent {
    let mut event = event.clone();
    if let CircuitEvent::TurnClassified {
        node_id,
        classification: Some(_),
        output,
        binding,
    } = &mut event
    {
        if binding.is_none() {
            let text = output
                .clone()
                .unwrap_or_else(|| "Synthetic final report".into());
            *binding = Some(record_report_evidence(run, node_id, &text));
            *output = Some(text);
        }
    }
    event
}

pub(crate) fn record_report_evidence(
    run: &mut RunView,
    owner: &str,
    text: &str,
) -> ClassificationBinding {
    use sha2::{Digest, Sha256};
    record_report_evidence_for_turn(
        run,
        owner,
        text,
        &format!("turn-{}", hex::encode(Sha256::digest(text.as_bytes()))),
    )
}

pub(crate) fn record_report_evidence_for_turn(
    run: &mut RunView,
    owner: &str,
    text: &str,
    turn_id: &str,
) -> ClassificationBinding {
    use sha2::{Digest, Sha256};
    let step = run.step(owner).expect("native evidence fixture owner");
    let agent_node_id = step
        .agent_node_id
        .or_else(|| run.resolve_target_agent(owner))
        .expect("native evidence fixture target");
    let attempt = step.attempt;
    let revision = hex::encode(Sha256::digest(text.as_bytes()));
    let identity = ObservationIdentity {
        run_id: run.run_id,
        step_id: owner.into(),
        attempt,
        agent_node_id,
        session_incarnation: Some("100".into()),
        session_id: Some(format!("session-{agent_node_id}")),
        turn_id: Some(turn_id.into()),
        report_revision: None,
    };
    let input_guard = ObservationInputFence {
        transcript_guard: None,
        report_guard: None,
        agent_node_id,
        input_stamp: format!("input-{turn_id}"),
        observed_at_ms: 1000,
        session_id: identity.session_id.clone().unwrap(),
        session_incarnation: "100".into(),
    };
    let observations = [
        ObservedWorkFact::ForegroundTerminated,
        ObservedWorkFact::OwnershipCovered,
        ObservedWorkFact::AssistantReport {
            text: text.into(),
            revision: revision.clone(),
        },
    ]
    .into_iter()
    .enumerate()
    .map(|(index, fact)| CircuitObservation {
        identity: identity.clone(),
        source: "synthetic_adapter".into(),
        source_id: Some(format!("{revision}:{index}")),
        observed_at_ms: 1000,
        authoritative: true,
        fact,
    })
    .collect();
    advance(
        run,
        &CircuitEvent::ObservationBatch {
            receipt_id: 0,
            expected: identity,
            observations,
            stale: false,
            input_guard: Some(input_guard.clone()),
        },
    );
    let evidence: WorkEvidence = serde_json::from_str(
        run.context
            .get(&format!("node.{owner}.evidence.{attempt}"))
            .expect("recorded evidence"),
    )
    .unwrap();
    ClassificationBinding {
        classifier: None,
        owner: evidence.identity.unwrap(),
        report_revision: revision,
        input_guard,
    }
}

/// Graph-routing fixtures must supply terminal ownership evidence; a legacy
/// process/status callback is deliberately insufficient for assigned work.
pub(crate) fn advance_with_completion_evidence(
    run: &mut RunView,
    event: &CircuitEvent,
) -> Transition {
    if let CircuitEvent::AgentFinished {
        agent_node_id,
        success: true,
        output,
    } = event
    {
        if let Some(step) = run.steps.iter().find(|step| {
            step.status == super::stepper::StepStatus::Running
                && step.agent_node_id == Some(*agent_node_id)
        }) {
            let identity = ObservationIdentity {
                run_id: run.run_id,
                step_id: step.node_id.clone(),
                attempt: step.attempt,
                agent_node_id: *agent_node_id,
                session_incarnation: Some("100".into()),
                session_id: Some(format!("session-{agent_node_id}")),
                turn_id: Some(format!("finished-{}", step.attempt)),
                report_revision: None,
            };
            let mut facts = vec![
                ObservedWorkFact::ForegroundTerminated,
                ObservedWorkFact::OwnershipCovered,
                ObservedWorkFact::AssignedWorkCompleted,
            ];
            if let Some(text) = output {
                facts.push(ObservedWorkFact::AssistantReport {
                    text: text.clone(),
                    revision: "completion-report".into(),
                });
            }
            let observations = facts
                .into_iter()
                .enumerate()
                .map(|(index, fact)| CircuitObservation {
                    identity: identity.clone(),
                    source: "synthetic_completion_adapter".into(),
                    source_id: Some(index.to_string()),
                    observed_at_ms: 1000,
                    authoritative: true,
                    fact,
                })
                .collect();
            return advance(
                run,
                &CircuitEvent::ObservationBatch {
                    receipt_id: 0,
                    expected: identity,
                    observations,
                    stale: false,
                    input_guard: None,
                },
            );
        }
    }
    advance(run, event)
}

fn close_reviewer_before(graph: &mut CircuitGraph, next: &str) {
    graph.nodes.push(CircuitNode {
        id: "close_reviewer".into(),
        kind: CircuitNodeKind::CloseAgentNode {
            target_node_id: Some("reviewer".into()),
        },
    });
    graph.edges.push(CircuitEdge {
        from: "close_reviewer".into(),
        to: next.into(),
        condition: EdgeCondition::Always,
    });
}

/// The issue-review topology shipped just before merge verification: the
/// implementer was asked to merge and the run completed once that was delivered.
pub(crate) fn publication_flow_issue_review() -> CircuitGraph {
    let mut graph = CircuitGraph::publication_flow_template();
    graph.replace_stock_text(
        "merge",
        &crate::review_contract::merge_approved_pr(
            "PR #{{pr.number}} ({{pr.url}})",
            " {{pr.number}}",
        ),
        &crate::review_contract::legacy_merge_prompt(
            "PR #{{pr.number}} ({{pr.url}})",
            " {{pr.number}}",
        ),
    );
    graph.validate().unwrap();
    graph
}

/// The issue-review topology shipped before the publication flow: a reviewer
/// closed after every feedback round, re-entry at the wrap-up, no merge.
pub(crate) fn pre_publication_issue_review() -> CircuitGraph {
    let mut graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    let added = [
        "review_round",
        "re_review",
        "merge",
        "merge_wait",
        "merge_verify",
        "close_implementer",
        "merge_blocked",
        "merge_unconfirmed",
    ];
    graph
        .nodes
        .retain(|node| !added.contains(&node.id.as_str()));
    graph
        .edges
        .retain(|edge| !added.contains(&edge.from.as_str()));
    assert!(graph.retarget_edge("reviewer", "review_round", "review_classifier"));
    assert!(graph.retarget_edge("close_approved", "merge", "complete"));
    assert!(graph.retarget_edge("follow_feedback", "feedback_classifier", "close_reviewer"));
    assert!(graph.retarget_edge("review_retry", "re_review", "finish"));
    close_reviewer_before(&mut graph, "feedback_classifier");
    graph.replace_stock_text(
        "follow_feedback",
        &CircuitGraph::review_feedback_prompt(crate::review_contract::PR_FEEDBACK_SCOPE),
        &CircuitGraph::review_feedback_prompt(crate::review_contract::LEGACY_PR_FEEDBACK_SCOPE),
    );
    graph.replace_stock_text(
        "complete",
        CircuitGraph::PR_MERGED_MESSAGE,
        CircuitGraph::LEGACY_PR_APPROVED_MESSAGE,
    );
    graph.validate().unwrap();
    graph
}

/// A saved issue-review circuit as a user's database held it before the
/// feedback route repair (the fixture is that row's graph): the verdict upgrade
/// had left a `completed` route into `follow_feedback` beside the `working` one.
pub(crate) fn stuck_issue_review() -> CircuitGraph {
    CircuitGraph::from_json(include_str!(
        "../../tests/fixtures/stuck-issue-review-circuit.json"
    ))
    .unwrap()
}

/// [`stuck_issue_review`] after the repair and the upgrades it unblocks.
pub(crate) fn repaired_stuck_issue_review() -> CircuitGraph {
    let mut graph = stuck_issue_review();
    assert!(super::stored_graph::upgrade(
        &mut graph,
        super::stored_graph::UpgradeTarget::Blueprint
    ));
    graph
}

/// The title-bar review shape shipped before the publication flow: a fresh
/// reviewer every round, closed after feedback, and no publish or merge.
pub(crate) fn pre_publication_local_review(rounds: i32) -> CircuitGraph {
    use super::model_node_review::LOCAL_APPROVED_MESSAGE;
    use super::stored_graph::LEGACY_LOCAL_APPROVED_MESSAGE;
    let mut graph = CircuitGraph::agent_review(None, None, rounds);
    let added = [
        "publish",
        "await_publish",
        "confirm_publish",
        "publish_ready",
        "review_round",
        "re_review",
        "merge",
    ];
    graph
        .nodes
        .retain(|node| !added.contains(&node.id.as_str()));
    graph
        .edges
        .retain(|edge| !added.contains(&edge.from.as_str()));
    assert!(graph.retarget_edge("source_ready", "publish", "reviewer"));
    assert!(graph.retarget_edge("reviewer", "review_round", "verdict"));
    assert!(graph.retarget_edge("feedback", "await_fixes", "close_reviewer"));
    assert!(graph.retarget_edge("retry", "re_review", "reviewer"));
    assert!(graph.retarget_edge("close_approved", "merge", "approved"));
    close_reviewer_before(&mut graph, "await_fixes");
    graph.replace_stock_text(
        "feedback",
        &CircuitGraph::review_feedback_prompt(crate::review_contract::LOCAL_FEEDBACK_SCOPE),
        &CircuitGraph::review_feedback_prompt(crate::review_contract::LEGACY_LOCAL_FEEDBACK_SCOPE),
    );
    graph.replace_stock_text(
        "approved",
        LOCAL_APPROVED_MESSAGE,
        LEGACY_LOCAL_APPROVED_MESSAGE,
    );
    graph.validate().unwrap();
    graph
}
