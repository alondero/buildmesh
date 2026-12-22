use super::lineage::RunLineage;
use super::model::{CircuitGraph, CircuitNodeKind};
use super::stepper::review_retry_gate;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RoundLimit {
    Unlimited,
    Rounds(i32),
}

impl RoundLimit {
    pub(crate) fn allows_another_after(self, attempt: i32) -> bool {
        match self {
            Self::Unlimited => true,
            Self::Rounds(rounds) => attempt < rounds,
        }
    }

    pub(crate) fn wire_value(self) -> i32 {
        match self {
            Self::Unlimited => 0,
            Self::Rounds(rounds) => rounds.max(1),
        }
    }
}

impl std::fmt::Display for RoundLimit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unlimited => formatter.write_str("unlimited"),
            Self::Rounds(rounds) => rounds.fmt(formatter),
        }
    }
}

pub(crate) fn gate_limit<'a>(
    graph: &CircuitGraph,
    gate_id: &str,
    context: impl Fn(&str) -> Option<&'a str>,
) -> Option<RoundLimit> {
    let CircuitNodeKind::RetryLimit { max_retries } = graph.node(gate_id)?.kind else {
        return None;
    };
    let stored = |key| context(key).and_then(|value| value.parse::<i32>().ok());
    if review_retry_gate(graph, gate_id) {
        match stored("review.round_limit") {
            Some(0) => return Some(RoundLimit::Unlimited),
            Some(rounds) if rounds > 0 => return Some(RoundLimit::Rounds(rounds)),
            _ => {}
        }
    }
    let started_with = RunLineage::decode(&context)
        .is_local_preset()
        .then(|| stored("retry.max_retries"))
        .flatten()
        .filter(|rounds| *rounds > 0);
    Some(RoundLimit::Rounds(started_with.unwrap_or(max_retries)))
}

pub(crate) fn review_limit<'a>(
    graph: &CircuitGraph,
    context: impl Fn(&str) -> Option<&'a str>,
) -> Option<RoundLimit> {
    let gate = graph
        .nodes
        .iter()
        .find(|node| review_retry_gate(graph, &node.id))?;
    gate_limit(graph, &gate.id, context)
}

#[cfg(test)]
#[path = "round_limit_tests.rs"]
mod tests;
