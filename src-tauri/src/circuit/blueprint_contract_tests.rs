use super::*;
use crate::circuit::model::validate_circuit_request;

#[test]
fn built_in_catalog_covers_every_blueprint_kind() {
    for contract in BUILT_IN_CATALOG {
        assert_eq!(
            contract.allowed_triggers,
            contract.marker.allowed_triggers(),
            "catalog's allowed_triggers drifted from the model"
        );
        assert_eq!(
            contract.allows_manual_trigger_now,
            contract.marker.allows_manual_trigger_now(),
            "catalog's allows_manual_trigger_now drifted from the model"
        );
    }
}

#[test]
fn every_blueprint_passes_validate_and_round_trips_through_graph_json() {
    for contract in BUILT_IN_CATALOG {
        let graph = build_graph(contract.marker, "do the thing", "buildmesh:run");
        graph
            .validate()
            .unwrap_or_else(|err| panic!("{:?} failed validate(): {err}", contract.marker));
        let json = graph
            .to_json()
            .unwrap_or_else(|err| panic!("{:?} failed to_json: {err}", contract.marker));
        let parsed = CircuitGraph::from_json(&json)
            .unwrap_or_else(|err| panic!("{:?} failed from_json: {err}", contract.marker));
        assert_eq!(
            parsed, graph,
            "{:?} graph_json round-trip is lossy",
            contract.marker
        );
    }
}

#[test]
fn every_blueprint_has_the_required_node_ids_in_canonical_order() {
    for contract in BUILT_IN_CATALOG {
        let graph = build_graph(contract.marker, "p", "buildmesh:run");
        let actual: Vec<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(
            &actual[..],
            contract.required_node_ids,
            "{:?} topology drifted from contract",
            contract.marker
        );
    }
}

#[test]
fn every_blueprint_has_the_required_edges_with_conditions() {
    for contract in BUILT_IN_CATALOG {
        let graph = build_graph(contract.marker, "p", "buildmesh:run");
        for (from, to, expected_condition) in contract.required_edges {
            let edge = graph
                .edges
                .iter()
                .find(|edge| edge.from == *from && edge.to == *to)
                .unwrap_or_else(|| {
                    panic!(
                        "{:?}: missing required edge {} → {}",
                        contract.marker, from, to
                    )
                });
            assert_eq!(
                &edge.condition, expected_condition,
                "{:?}: edge {} → {} condition drifted",
                contract.marker, from, to
            );
        }
    }
}

#[test]
fn every_blueprint_carries_its_marker_in_the_graph_ast() {
    for contract in BUILT_IN_CATALOG {
        let graph = build_graph(contract.marker, "p", "buildmesh:run");
        assert_eq!(
            graph.blueprint,
            Some(contract.marker),
            "{:?} graph JSON must carry its blueprint marker",
            contract.marker
        );
        let parsed = CircuitGraph::from_json(&graph.to_json().unwrap()).unwrap();
        assert_eq!(parsed.blueprint, Some(contract.marker));
    }
}

#[test]
fn walking_skeleton_accepts_every_trigger_root() {
    let triggers = [
        CircuitNodeKind::Manual,
        CircuitNodeKind::Interval {
            interval_seconds: 60,
        },
        CircuitNodeKind::GithubIssueLabel {
            label: "buildmesh:run".into(),
        },
        CircuitNodeKind::GithubPullRequestLabel {
            label: "review-me".into(),
        },
        CircuitNodeKind::CloudSessionPullRequest { max_rounds: 1 },
    ];
    for trigger in triggers {
        let graph = CircuitGraph::triggered_skeleton("p", trigger.clone());
        graph
            .validate()
            .unwrap_or_else(|err| panic!("walking_skeleton rejected trigger {trigger:?}: {err}"));
    }
}

#[test]
fn review_blueprint_requires_an_issue_label_trigger_root() {
    let review = BUILT_IN_CATALOG
        .iter()
        .find(|c| c.marker == CircuitBlueprintKind::IssueDrivenAutopilotReview)
        .expect("review blueprint is in the catalog");
    assert_eq!(
        review.allowed_triggers,
        &[CircuitTriggerKind::GithubIssueLabel],
        "review blueprint trigger vocabulary must remain GitHub issue label only"
    );
    assert!(!review.allows_manual_trigger_now);
}

#[test]
fn walking_skeleton_allows_manual_trigger_now() {
    let walking = BUILT_IN_CATALOG
        .iter()
        .find(|c| c.marker == CircuitBlueprintKind::WalkingSkeleton)
        .expect("walking skeleton is in the catalog");
    assert!(walking.allows_manual_trigger_now);
}

#[test]
fn review_blueprint_carries_the_user_visible_pr_review_prompt() {
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    let reviewer = graph
        .node("reviewer")
        .expect("reviewer node is required by contract");
    match &reviewer.kind {
        CircuitNodeKind::SpawnAgentNode { prompt, .. } => {
            assert!(
                prompt.contains(CircuitGraph::PR_REVIEW_PROMPT),
                "reviewer prompt must carry the canonical PR_REVIEW_PROMPT contract"
            );
            assert!(
                prompt.contains("post the findings as a PR comment"),
                "reviewer prompt must retain the PR comment delivery instruction"
            );
            assert!(
                !CircuitGraph::PR_REVIEW_PROMPT.contains("grumpy senior"),
                "PR_REVIEW_PROMPT must rely on REVIEW_POLICY for reviewer persona"
            );
            assert!(
                prompt.contains("{{pr.url}}"),
                "reviewer prompt must inject the PR URL"
            );
        }
        other => panic!("reviewer must be a SpawnAgentNode, got {other:?}"),
    }
}

#[test]
fn review_blueprint_implementation_agent_receives_issue_body_as_first_turn() {
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    let implementer = graph
        .node("implementer")
        .expect("implementer node required");
    match &implementer.kind {
        CircuitNodeKind::SpawnAgentNode { prompt, .. } => {
            assert!(
                prompt.contains("{{issue.prefill}}"),
                "implementer first turn must be the issue body"
            );
        }
        other => panic!("implementer must be SpawnAgentNode, got {other:?}"),
    }
}

#[test]
fn review_blueprint_open_pr_failure_routes_through_wrapup_retry_not_reviewer() {
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    let open_pr_to_reviewer: Vec<&super::super::model::CircuitEdge> = graph
        .edges
        .iter()
        .filter(|e| e.from == "open_pr" && e.to == "reviewer")
        .collect();
    assert_eq!(open_pr_to_reviewer.len(), 1);
    let open_pr_failed: Vec<&super::super::model::CircuitEdge> = graph
        .edges
        .iter()
        .filter(|e| {
            e.from == "open_pr"
                && matches!(e.condition, EdgeCondition::OnOutcome(StepOutcome::Failed))
        })
        .collect();
    assert_eq!(open_pr_failed.len(), 1);
    assert_eq!(open_pr_failed[0].to, "wrapup_retry");
}

#[test]
fn review_blueprint_keeps_reviewer_open_until_approval_then_hands_off_the_merge() {
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    assert!(graph.node("close_reviewer").is_none());
    assert_eq!(
        graph.children("follow_feedback"),
        vec!["feedback_classifier".to_string()]
    );
    match &graph
        .node("re_review")
        .expect("re_review required by contract")
        .kind
    {
        CircuitNodeKind::InjectPty { target_node_id, .. } => {
            assert_eq!(target_node_id.as_deref(), Some("reviewer"));
        }
        other => panic!("re_review must be InjectPty, got {other:?}"),
    }
    match &graph
        .node("close_approved")
        .expect("close_approved required by contract")
        .kind
    {
        CircuitNodeKind::CloseAgentNode { target_node_id } => {
            assert_eq!(target_node_id.as_deref(), Some("reviewer"));
        }
        other => panic!("close_approved must be CloseAgentNode, got {other:?}"),
    }
    match &graph
        .node("merge")
        .expect("merge required by contract")
        .kind
    {
        CircuitNodeKind::InjectPty { target_node_id, .. } => {
            assert_eq!(target_node_id.as_deref(), Some("implementer"));
        }
        other => panic!("merge must be InjectPty, got {other:?}"),
    }
    match &graph
        .node("close_implementer")
        .expect("close_implementer required by contract")
        .kind
    {
        CircuitNodeKind::CloseAgentNode { target_node_id } => {
            assert_eq!(target_node_id.as_deref(), Some("implementer"));
        }
        other => panic!("close_implementer must be CloseAgentNode, got {other:?}"),
    }
}

#[test]
fn review_blueprint_review_retry_exhaustion_has_a_separate_notification() {
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    let retry = graph
        .node("review_retry")
        .expect("review_retry required by contract");
    match &retry.kind {
        CircuitNodeKind::RetryLimit { max_retries } => assert_eq!(*max_retries, 3),
        other => panic!("review_retry must be RetryLimit, got {other:?}"),
    }
    let retry_failed: Vec<&super::super::model::CircuitEdge> = graph
        .edges
        .iter()
        .filter(|e| {
            e.from == "review_retry"
                && matches!(e.condition, EdgeCondition::OnOutcome(StepOutcome::Failed))
        })
        .collect();
    assert_eq!(retry_failed.len(), 1);
    assert_eq!(retry_failed[0].to, "review_exhausted");
}

#[test]
fn review_blueprint_collaborator_gate_requires_human_approval() {
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    let gate = graph
        .node("collaborator_gate")
        .expect("collaborator_gate required by contract");
    match &gate.kind {
        CircuitNodeKind::CollaboratorCheck { require_approval } => {
            assert!(
                *require_approval,
                "collaborator_gate must require human approval"
            );
        }
        other => panic!("collaborator_gate must be CollaboratorCheck, got {other:?}"),
    }
}

#[test]
fn review_blueprint_exercises_gates_joins_and_clasifiers() {
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
    let mut saw_retry = false;
    let mut saw_collab = false;
    let mut saw_classifier = 0;
    let mut saw_join = 0;
    for node in &graph.nodes {
        match node.kind {
            CircuitNodeKind::RetryLimit { .. } => saw_retry = true,
            CircuitNodeKind::CollaboratorCheck {
                require_approval: true,
            } => saw_collab = true,
            CircuitNodeKind::LlmTurnClassifier { .. } => saw_classifier += 1,
            CircuitNodeKind::AnyCompleted | CircuitNodeKind::AllCompleted => saw_join += 1,
            _ => {}
        }
    }
    assert!(
        saw_retry,
        "review blueprint must bound its loops with a RetryLimit"
    );
    assert!(
        saw_collab,
        "review blueprint must gate the implementation on human approval"
    );
    assert!(
        saw_classifier >= 2,
        "review blueprint needs at least 2 LLM classifiers"
    );
    assert!(
        saw_join >= 1,
        "review blueprint needs at least one join (finish_round)"
    );
}

#[test]
fn walking_skeleton_is_a_single_spawn_chain_with_no_gates_or_joins() {
    let graph = CircuitGraph::walking_skeleton("p");
    let structural: Vec<&CircuitNodeKind> = graph
        .nodes
        .iter()
        .map(|n| &n.kind)
        .filter(|k| {
            matches!(
                k,
                CircuitNodeKind::RetryLimit { .. }
                    | CircuitNodeKind::CollaboratorCheck { .. }
                    | CircuitNodeKind::DeterministicVerification { .. }
                    | CircuitNodeKind::LlmTurnClassifier { .. }
                    | CircuitNodeKind::AllCompleted
                    | CircuitNodeKind::AnyCompleted
            )
        })
        .collect();
    assert!(
        structural.is_empty(),
        "walking_skeleton must remain gate/join-free: {structural:?}"
    );
    let spawn = graph.node("spawn").expect("spawn required");
    match &spawn.kind {
        CircuitNodeKind::SpawnAgentNode { prompt, .. } => assert!(prompt.is_empty()),
        other => panic!("spawn must be SpawnAgentNode, got {other:?}"),
    }
}

#[test]
fn every_prompt_assertion_holds_against_the_canonical_builder() {
    for contract in BUILT_IN_CATALOG {
        for assertion in contract.prompt_assertions {
            let graph = build_graph(contract.marker, "p", "buildmesh:run");
            let node = graph.node(assertion.node_id).unwrap_or_else(|| {
                panic!(
                    "{:?}: prompt assertion targets missing node '{}'",
                    contract.marker, assertion.node_id
                )
            });
            let prompt = match &node.kind {
                CircuitNodeKind::SpawnAgentNode { prompt, .. }
                | CircuitNodeKind::InjectPty { prompt, .. }
                | CircuitNodeKind::Notify {
                    message: prompt, ..
                } => prompt.as_str(),
                CircuitNodeKind::GithubAction {
                    comment: Some(comment),
                    ..
                } => comment.as_str(),
                other => panic!(
                    "{:?}: prompt assertion on '{}' targets a non-prompt node kind: {other:?}",
                    contract.marker, assertion.node_id
                ),
            };
            assert!(
                prompt.contains(assertion.must_contain),
                "{:?}: prompt for '{}' must contain {:?}, was {prompt:?}",
                contract.marker,
                assertion.node_id,
                assertion.must_contain
            );
        }
    }
}

#[test]
fn validate_circuit_request_rejects_incompatible_trigger_for_review_blueprint() {
    let err = validate_circuit_request(
        CircuitBlueprintKind::IssueDrivenAutopilotReview,
        Some(CircuitTriggerKind::Manual),
        None,
        None,
    )
    .unwrap_err();
    assert!(
        err.contains("IssueDrivenAutopilotReview"),
        "error must name the blueprint: {err}"
    );
}

#[test]
fn validate_circuit_request_accepts_walking_skeleton_with_every_trigger_root() {
    for trigger in [
        CircuitTriggerKind::Manual,
        CircuitTriggerKind::Interval,
        CircuitTriggerKind::GithubIssueLabel,
        CircuitTriggerKind::GithubPrLabel,
        CircuitTriggerKind::CloudSessionPr,
    ] {
        validate_circuit_request(
            CircuitBlueprintKind::WalkingSkeleton,
            Some(trigger),
            if matches!(
                trigger,
                CircuitTriggerKind::GithubIssueLabel | CircuitTriggerKind::GithubPrLabel
            ) {
                Some("buildmesh:run")
            } else {
                None
            },
            if matches!(trigger, CircuitTriggerKind::Interval) {
                Some(120)
            } else {
                None
            },
        )
        .unwrap_or_else(|err| panic!("walking_skeleton rejected {trigger:?}: {err}"));
    }
}

#[test]
fn validate_circuit_request_rejects_empty_github_label() {
    let err = validate_circuit_request(
        CircuitBlueprintKind::WalkingSkeleton,
        Some(CircuitTriggerKind::GithubIssueLabel),
        Some("   "),
        None,
    )
    .unwrap_err();
    assert!(
        err.to_lowercase().contains("label"),
        "error must mention the label: {err}"
    );
}

#[test]
fn validate_circuit_request_clamps_interval_to_60s_to_7d() {
    let validated = validate_circuit_request(
        CircuitBlueprintKind::WalkingSkeleton,
        Some(CircuitTriggerKind::Interval),
        None,
        Some(5),
    )
    .unwrap();
    assert_eq!(validated.interval_seconds, Some(60));

    let validated = validate_circuit_request(
        CircuitBlueprintKind::WalkingSkeleton,
        Some(CircuitTriggerKind::Interval),
        None,
        Some(30 * 24 * 3_600),
    )
    .unwrap();
    assert_eq!(validated.interval_seconds, Some(7 * 24 * 3_600));
}
