use super::*;
use crate::circuit::context::CircuitContext;

fn context(pairs: &[(&str, &str)]) -> CircuitContext {
    let mut context = CircuitContext::new();
    for (key, value) in pairs {
        context.set(key, *value);
    }
    context
}

fn limit(authored: i32, pairs: &[(&str, &str)]) -> Option<RoundLimit> {
    let context = context(pairs);
    review_limit(&CircuitGraph::agent_review(None, None, authored), |key| {
        context.get(key)
    })
}

const PRESET: (&str, &str) = ("source.review_preset", "1");

#[test]
fn a_run_override_wins_then_the_started_count_then_the_graph() {
    let started = ("retry.max_retries", "5");
    assert_eq!(limit(3, &[]), Some(RoundLimit::Rounds(3)));
    assert_eq!(limit(3, &[PRESET, started]), Some(RoundLimit::Rounds(5)));
    assert_eq!(limit(3, &[started]), Some(RoundLimit::Rounds(3)));
    assert_eq!(
        limit(3, &[PRESET, started, ("review.round_limit", "2")]),
        Some(RoundLimit::Rounds(2))
    );
}

#[test]
fn only_a_run_override_of_zero_is_unlimited() {
    assert_eq!(
        limit(3, &[("review.round_limit", "0")]),
        Some(RoundLimit::Unlimited)
    );
    let authored_zero = limit(0, &[]).unwrap();
    assert_eq!(authored_zero, RoundLimit::Rounds(0));
    assert!(!authored_zero.allows_another_after(1));
    assert_eq!(authored_zero.wire_value(), 1);
}

#[test]
fn a_value_that_is_not_a_limit_is_ignored() {
    for stored in ["-1", "unlimited", ""] {
        assert_eq!(
            limit(3, &[("review.round_limit", stored)]),
            Some(RoundLimit::Rounds(3)),
            "{stored:?}"
        );
    }
}

#[test]
fn an_override_leaves_a_retry_gate_outside_the_review_loop_alone() {
    let mut graph = CircuitGraph::agent_review(None, None, 3);
    let mut publish = graph.node("retry").unwrap().clone();
    publish.id = "publish_retry".into();
    publish.kind = CircuitNodeKind::RetryLimit { max_retries: 7 };
    graph.nodes.insert(0, publish);
    let context = context(&[("review.round_limit", "0")]);
    let get = |key: &str| context.get(key);
    assert_eq!(
        gate_limit(&graph, "publish_retry", get),
        Some(RoundLimit::Rounds(7))
    );
    assert_eq!(review_limit(&graph, get), Some(RoundLimit::Unlimited));
}
