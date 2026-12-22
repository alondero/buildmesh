use crate::circuit::model::{CircuitGraph, StepOutcome};
use crate::circuit::stepper::{RunState, RunView, StepStatus};
use crate::db::circuit::context_store::{load_logical_run, LogicalContext};
use crate::db::{self, CircuitStepOp, DbError};

pub(super) enum RunPayload {
    Ready {
        graph: CircuitGraph,
        context: LogicalContext,
    },
    Unavailable(String),
    Corrupt(CorruptPayload),
}

#[derive(Debug, PartialEq)]
pub(super) struct CorruptPayload {
    ledger_node: &'static str,
    pub(super) reason: String,
}

pub(super) fn load_run_payload(active: &db::ActiveCircuitRun) -> RunPayload {
    let graph = match CircuitGraph::from_json(&active.circuit_graph_json) {
        Ok(graph) => graph,
        Err(error) => {
            return RunPayload::Corrupt(CorruptPayload {
                ledger_node: "__graph__",
                reason: format!("circuit graph is unreadable: {error}"),
            })
        }
    };
    match load_logical_run(active.run.id) {
        Ok(context) => RunPayload::Ready { graph, context },
        Err(error) if is_stored_value_error(&error) => RunPayload::Corrupt(CorruptPayload {
            ledger_node: "__context__",
            reason: format!("circuit context is unreadable: {error}"),
        }),
        Err(error) => RunPayload::Unavailable(format!("circuit context read failed: {error}")),
    }
}

fn is_stored_value_error(error: &DbError) -> bool {
    match error {
        DbError::Sql(error) => matches!(
            error,
            rusqlite::Error::FromSqlConversionFailure(..)
                | rusqlite::Error::InvalidColumnType(..)
                | rusqlite::Error::Utf8Error(..)
        ),
        DbError::Json(_) | DbError::Rendered(_) => true,
        DbError::NotFound { .. } | DbError::Conflict { .. } | DbError::InvalidInput { .. } => false,
    }
}

pub(super) fn fail_corrupt_run(run_id: i64, payload: &CorruptPayload) -> Result<(), String> {
    commit_failure(
        run_id,
        &[terminal_step_op(
            payload.ledger_node,
            1,
            StepStatus::Failed,
            StepOutcome::Failed,
            &payload.reason,
        )],
    )
}

pub(super) fn fail_run_steps<'a>(
    view: &RunView,
    node_ids: impl IntoIterator<Item = &'a str>,
    reason: &str,
) -> Result<(), String> {
    commit_failure(view.run_id, &failed_step_ops(view, node_ids, reason))
}

pub(super) fn fail_run_with_lost_agent(
    view: &RunView,
    node_id: &str,
    reason: &str,
) -> Result<(), String> {
    commit_failure(
        view.run_id,
        &[terminal_step_op(
            node_id,
            attempt_of(view, node_id),
            StepStatus::Cancelled,
            StepOutcome::Cancelled,
            reason,
        )],
    )
}

pub(super) fn failed_step_ops<'a>(
    view: &RunView,
    node_ids: impl IntoIterator<Item = &'a str>,
    reason: &str,
) -> Vec<CircuitStepOp> {
    let mut seen = std::collections::HashSet::new();
    node_ids
        .into_iter()
        .filter(|node_id| seen.insert(*node_id))
        .map(|node_id| {
            terminal_step_op(
                node_id,
                attempt_of(view, node_id),
                StepStatus::Failed,
                StepOutcome::Failed,
                reason,
            )
        })
        .collect()
}

fn attempt_of(view: &RunView, node_id: &str) -> i32 {
    view.step(node_id).map_or(1, |step| step.attempt)
}

fn terminal_step_op(
    node_id: &str,
    attempt: i32,
    status: StepStatus,
    outcome: StepOutcome,
    reason: &str,
) -> CircuitStepOp {
    CircuitStepOp {
        node_id: node_id.to_string(),
        status: status.as_db_str().to_string(),
        outcome: Some(Some(outcome.as_db_str().to_string())),
        error: Some(Some(reason.to_string())),
        agent_node_id: None,
        attempt,
        fresh_attempt: false,
    }
}

fn commit_failure(run_id: i64, steps: &[CircuitStepOp]) -> Result<(), String> {
    db::commit_circuit_advance(run_id, Some(RunState::Failed.as_db_str()), None, steps)
        .map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "run_failure_tests.rs"]
mod tests;
