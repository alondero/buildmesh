//! Sibling tests for `circuit::model` validation added by issue #2093.
//!
//! Run with: cd src-tauri && cargo test circuit::model_tests
use super::*;

fn node(id: &str, kind: CircuitNodeKind) -> CircuitNode {
    CircuitNode {
        id: id.into(),
        kind,
    }
}

#[test]
fn validate_rejects_two_outcomes_from_one_step_into_one_node() {
    let g = CircuitGraph {
        version: CIRCUIT_GRAPH_VERSION,
        blueprint: None,
        nodes: vec![
            node("review", CircuitNodeKind::Manual),
            node("fix", CircuitNodeKind::Manual),
        ],
        edges: vec![
            CircuitEdge {
                from: "review".into(),
                to: "fix".into(),
                condition: EdgeCondition::OnOutcome(StepOutcome::Completed),
            },
            CircuitEdge {
                from: "review".into(),
                to: "fix".into(),
                condition: EdgeCondition::OnOutcome(StepOutcome::Working),
            },
        ],
    };
    let error = g.validate().unwrap_err();
    assert!(error.contains("can never start"), "{error}");
    assert!(error.contains("review -> fix"), "{error}");
}
