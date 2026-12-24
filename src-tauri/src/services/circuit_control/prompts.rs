use tauri::AppHandle;

use crate::circuit::context::CircuitContext;
use crate::circuit::model::{CircuitBlueprintKind, CircuitGraph};
use crate::models::{AutopilotCircuit, AutopilotCircuitRun};
use crate::preferences::AppPreferences;

pub fn queue_prompt(
    app: Option<&AppHandle>,
    mesh_id: i64,
    prompt: &str,
    circuit_id: Option<i64>,
    preferences: &AppPreferences,
) -> Result<AutopilotCircuitRun, String> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err("Write a prompt before queueing it.".into());
    }

    let run = {
        let mut conn = crate::db::write_conn();
        let circuit = match circuit_id {
            Some(id) => explicit_prompt_circuit(&conn, mesh_id, id)?,
            None => {
                let circuits =
                    crate::db::circuit::ledger::list_autopilot_circuits_inner(&conn, mesh_id)
                        .map_err(|e| e.to_string())?;
                let eligible: Vec<&AutopilotCircuit> = circuits
                    .iter()
                    .filter(|circuit| eligible(circuit))
                    .collect();
                match eligible.as_slice() {
                    [] => {
                        return Err(
                            "This mesh has no enabled issue review circuit. Create and enable one before queueing prompts."
                                .into(),
                        )
                    }
                    [circuit] => (*circuit).clone(),
                    _ => {
                        return Err(
                            "This mesh has more than one enabled issue review circuit. Choose which circuit should run the prompt."
                                .into(),
                        )
                    }
                }
            }
        };

        let title = prompt_title(prompt);
        let mesh_reviewer: Option<String> = conn
            .query_row(
                "SELECT NULLIF(TRIM(reviewer_provider), '') FROM meshes WHERE id = ?1",
                [mesh_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let mut context = CircuitContext::new();
        context.with_circuit(circuit.id, &circuit.name, mesh_id);
        context.set("prompt.text", prompt);
        context.set("prompt.title", &title);
        context.set("issue.title", &title);
        context.set("issue.body", prompt);
        context.set("issue.author", "queued prompt");
        context.set("issue.url", "");
        context.set("issue.labels", "");
        context.set("issue.prefill", prompt);
        context.set(
            "review.provider",
            crate::preferences::resolve_reviewer_provider(
                None,
                mesh_reviewer,
                preferences.reviewer_provider.clone(),
            )
            .unwrap_or_default(),
        );
        context.set(
            "autopilot.finish_prompt",
            crate::circuit::finish::finish_prompt(None, Some("draft_pr")),
        );
        context.with_collaborator_gate(true);

        let identity = format!("prompt:{}", uuid::Uuid::new_v4());
        let run_id = crate::db::circuit::create_circuit_run_prepared_locked(
            &mut conn,
            circuit.id,
            mesh_id,
            &identity,
            &context.to_json()?,
            preferences,
        )
        .map_err(|e| e.to_string())?;
        let mut run = crate::db::circuit::ledger::get_circuit_run_inner(&conn, run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("queued prompt run {run_id} disappeared"))?;
        run.context_json = crate::db::circuit::context_store::load_served_json(&conn, run_id)
            .map_err(|e| e.to_string())?;
        run
    };

    crate::services::circuit_worker::emit_run_updated(app, run.id, &run.state);
    crate::services::circuit_worker::wake_circuit_worker();
    Ok(run)
}

fn explicit_prompt_circuit(
    conn: &rusqlite::Connection,
    mesh_id: i64,
    circuit_id: i64,
) -> Result<AutopilotCircuit, String> {
    let Some(circuit) = crate::db::circuit::ledger::get_autopilot_circuit_inner(conn, circuit_id)
        .map_err(|e| e.to_string())?
    else {
        return Err(
            "The selected circuit no longer exists. Refresh Circuits and try again.".into(),
        );
    };
    if circuit.mesh_id != mesh_id {
        return Err("The selected circuit does not belong to this mesh.".into());
    }
    if !circuit.enabled {
        return Err("The selected circuit is disabled. Enable it before queueing prompts.".into());
    }
    if !is_issue_review_circuit(&circuit) {
        return Err("Queued prompts require an issue review circuit.".into());
    }
    if circuit.is_preset {
        return Err("Queued prompts require a user-authored issue review circuit.".into());
    }
    Ok(circuit)
}

fn eligible(circuit: &AutopilotCircuit) -> bool {
    circuit.enabled && !circuit.is_preset && is_issue_review_circuit(circuit)
}

fn is_issue_review_circuit(circuit: &AutopilotCircuit) -> bool {
    CircuitGraph::from_json(&circuit.graph_json)
        .map(|graph| {
            graph.effective_blueprint() == CircuitBlueprintKind::IssueDrivenAutopilotReview
        })
        .unwrap_or(false)
}

fn prompt_title(prompt: &str) -> String {
    let first = prompt
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or(prompt);
    let collapsed = first.split_whitespace().collect::<Vec<_>>().join(" ");
    const MAX_CHARS: usize = 80;
    if collapsed.chars().count() <= MAX_CHARS {
        return collapsed;
    }
    let mut shortened: String = collapsed.chars().take(MAX_CHARS - 1).collect();
    while shortened.ends_with(char::is_whitespace) {
        shortened.pop();
    }
    shortened.push('…');
    shortened
}
