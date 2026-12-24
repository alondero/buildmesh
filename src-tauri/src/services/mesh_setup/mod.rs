pub mod catalog;
pub mod grants;

use std::collections::HashSet;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};

use crate::db;
use crate::models::{
    Mesh, MeshSetupApplyResult, MeshSetupFailure, MeshSetupProposal, MeshSetupReview,
    MeshSetupReviewItem, ProposedMeshSetting, WorktreeEnvironment,
};
use catalog::SetupChange;

pub const PROPOSAL_CHANGED_EVENT: &str = "mesh-setup-proposal-changed";

macro_rules! apply_guidance {
    () => {
        "You cannot apply a proposal yourself. The user applies it in Buildmesh under Project settings, General, Agent setup, by choosing Apply; while a proposal is pending, a Review changes button above your terminal in the desktop app opens it. If the user asks you to apply it or to make the changes, give them that route instead of looking for another way."
    };
}
pub(crate) use apply_guidance;

const MAX_SUMMARY_LENGTH: usize = 4000;
const MAX_REASON_LENGTH: usize = 1000;

static PROPOSAL_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

pub trait SettingsWriter {
    fn write(&self, mesh_id: i64, change: &SetupChange) -> Result<(), String>;
}

fn load_mesh(mesh_id: i64) -> Result<Mesh, String> {
    db::get_mesh_by_id(mesh_id).map_err(|e| format!("Mesh {mesh_id} is unavailable: {e}"))
}

fn load_environment(mesh_id: i64) -> Result<WorktreeEnvironment, String> {
    db::worktree_env::mesh_worktree_environment(mesh_id)
        .map_err(|e| format!("Could not read the worktree environment: {e}"))
}

fn load_proposal(mesh_id: i64) -> Result<Option<MeshSetupProposal>, String> {
    db::mesh_setup::setup_proposal(mesh_id)
        .map_err(|e| format!("Could not read the setup proposal: {e}"))
}

fn store_proposal(mesh_id: i64, proposal: Option<&MeshSetupProposal>) -> Result<(), String> {
    let rows = db::mesh_setup::set_setup_proposal(mesh_id, proposal)
        .map_err(|e| format!("Could not save the setup proposal: {e}"))?;
    if rows == 0 {
        return Err(format!("Mesh {mesh_id} no longer exists"));
    }
    Ok(())
}

fn platform(mesh: &Mesh) -> String {
    if cfg!(target_os = "windows") {
        crate::env::resolve_raw_path(&mesh.path)
            .env_type
            .to_string()
    } else {
        std::env::consts::OS.to_string()
    }
}

pub fn snapshot(mesh_id: i64) -> Result<Value, String> {
    let mesh = load_mesh(mesh_id)?;
    let environment = load_environment(mesh_id)?;
    let proposal = load_proposal(mesh_id)?;
    let current = catalog::current_values(&mesh, &environment);
    let settings: Vec<Value> = catalog::SETTINGS
        .iter()
        .map(|spec| {
            json!({
                "setting": spec.key,
                "label": spec.label,
                "description": spec.description,
                "current": current.get(spec.key).cloned().unwrap_or(Value::Null),
                "value_schema": (spec.schema)(),
            })
        })
        .collect();
    let folder = crate::env::to_host_path(&mesh.path);
    let folder = std::path::Path::new(&folder);
    let detected = if folder.is_dir() {
        json!({
            "project": crate::commands::project_detect::detect_in_dir(folder),
            "worktree_environment": crate::services::worktree_env::detect::detect(folder),
        })
    } else {
        json!({ "unavailable": format!("The Mesh folder {} cannot be read", folder.display()) })
    };
    Ok(json!({
        "mesh": {
            "id": mesh.id,
            "name": mesh.name,
            "path": mesh.path,
            "platform": platform(&mesh),
            "default_provider": mesh.default_provider,
            "reviewer_provider": mesh.reviewer_provider,
            "model": mesh.model,
            "effort": mesh.effort,
            "sandbox": mesh.sandbox,
        },
        "settings": settings,
        "detected": detected,
        "pending_proposal": proposal,
        "checklist": CHECKLIST,
        "next_step": concat!(
            "Inspect the repository, then call propose_mesh_setup with only the settings that should change and a reason for each. Nothing changes until the user applies the proposal. A new proposal replaces the pending one, so include every change you still recommend. ",
            apply_guidance!()
        ),
    }))
}

pub const CHECKLIST: &[&str] = &[
    "If the Mesh is already partly set up, look for gaps and mistakes rather than starting over; keep values that are right.",
    "Read the project instructions (README, CONTRIBUTING, CLAUDE.md, AGENTS.md), package manifests, build scripts, Makefiles, CI workflows, Docker Compose files and example environment files.",
    "Find the command that builds or checks the project and the command that runs it, and decide whether the Mesh root needs different ones.",
    "Choose up to ten custom commands a developer runs often: tests, lint, format, database reset, code generation.",
    "Work out what a fresh worktree needs before an agent can work in it (installing dependencies, initialising submodules, copying example environment files, generating code) and write it as one single-line setup command.",
    "Find ports, Compose project names, database names and other shared resources that collide when several worktrees run at once, and add worktree variables that keep them apart with {port}, {port+1} to {port+19} and {slot}.",
    "Check the branch new worktrees should start from against the repository's real default branch.",
    "Decide whether worktrees inside the repository would disturb its tooling, how many pre-spawn worktrees are worth their disk space, and how many Circuit runs this machine can build at once.",
    "Check a command before proposing it when that is quick and safe: confirm the script exists, or run a build or check that does not modify the repository. Do not start long-running servers or install global tools.",
    "Custom commands and worktree variables replace the whole list, so keep the existing entries that are still right.",
    "A fix that needs a project change, such as a port hard-coded in a config file, is follow-up work: describe it, and change project files only after the user agrees.",
];

#[derive(Debug, Clone, PartialEq)]
pub struct ProposeOutcome {
    pub proposal: Option<MeshSetupProposal>,
    pub unchanged: Vec<String>,
    pub replaced_pending: bool,
}

fn text_field<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str).map(str::trim)
}

pub fn validate_proposal(
    mesh: &Mesh,
    environment: &WorktreeEnvironment,
    node_id: Option<i64>,
    input: &Map<String, Value>,
    now: &str,
) -> Result<(Option<MeshSetupProposal>, Vec<String>), String> {
    let summary = text_field(input, "summary").unwrap_or_default();
    if summary.chars().count() > MAX_SUMMARY_LENGTH {
        return Err(format!(
            "summary is limited to {MAX_SUMMARY_LENGTH} characters"
        ));
    }
    let changes = input
        .get("changes")
        .and_then(Value::as_array)
        .ok_or("changes must be a list of {setting, value, reason} objects")?;
    let current = catalog::current_values(mesh, environment);
    let mut problems = Vec::new();
    let mut seen = HashSet::new();
    let mut accepted = Vec::new();
    let mut unchanged = Vec::new();
    for (index, change) in changes.iter().enumerate() {
        let Some(change) = change.as_object() else {
            problems.push(format!("changes[{index}] must be an object"));
            continue;
        };
        let Some(setting) = text_field(change, "setting").filter(|s| !s.is_empty()) else {
            problems.push(format!("changes[{index}] needs a setting name"));
            continue;
        };
        if !seen.insert(setting.to_string()) {
            problems.push(format!("{setting} appears more than once"));
            continue;
        }
        let reason = text_field(change, "reason").unwrap_or_default();
        if reason.is_empty() {
            problems.push(format!("{setting} needs a reason the user can review"));
            continue;
        }
        if reason.chars().count() > MAX_REASON_LENGTH {
            problems.push(format!(
                "The reason for {setting} is limited to {MAX_REASON_LENGTH} characters"
            ));
            continue;
        }
        let Some(value) = change.get("value") else {
            problems.push(format!("{setting} needs a value"));
            continue;
        };
        match catalog::parse(mesh, setting, value) {
            Ok(parsed) => {
                let normalized = parsed.value();
                if current.get(parsed.key()) == Some(&normalized) {
                    unchanged.push(parsed.key().to_string());
                } else {
                    accepted.push(ProposedMeshSetting {
                        setting: parsed.key().to_string(),
                        value: normalized,
                        reason: reason.to_string(),
                    });
                }
            }
            Err(error) => problems.push(error),
        }
    }
    if !problems.is_empty() {
        return Err(format!(
            "Nothing was saved. Fix these and propose again: {}",
            problems.join("; ")
        ));
    }
    let proposal = (!accepted.is_empty()).then(|| MeshSetupProposal {
        summary: summary.to_string(),
        proposed_at: now.to_string(),
        node_id,
        changes: accepted,
    });
    Ok((proposal, unchanged))
}

pub fn propose(
    mesh_id: i64,
    node_id: Option<i64>,
    input: &Map<String, Value>,
) -> Result<ProposeOutcome, String> {
    let _guard = PROPOSAL_LOCK.lock();
    let mesh = load_mesh(mesh_id)?;
    let environment = load_environment(mesh_id)?;
    let now = chrono::Utc::now().to_rfc3339();
    let (proposal, unchanged) = validate_proposal(&mesh, &environment, node_id, input, &now)?;
    let replaced_pending = load_proposal(mesh_id)?.is_some();
    store_proposal(mesh_id, proposal.as_ref())?;
    Ok(ProposeOutcome {
        proposal,
        unchanged,
        replaced_pending,
    })
}

fn ensure_reviewed(proposal: &MeshSetupProposal, reviewed: &str) -> Result<(), String> {
    if proposal.proposed_at == reviewed {
        return Ok(());
    }
    Err("The setup proposal changed after you opened it. Review the new proposal, then apply or dismiss it.".to_string())
}

fn review_of(
    mesh: &Mesh,
    environment: &WorktreeEnvironment,
    proposal: &MeshSetupProposal,
) -> MeshSetupReview {
    let current = catalog::current_values(mesh, environment);
    let items = proposal
        .changes
        .iter()
        .map(|change| {
            let label = catalog::spec(&change.setting)
                .map(|spec| spec.label)
                .unwrap_or(change.setting.as_str())
                .to_string();
            let current_value = current.get(&change.setting).cloned().unwrap_or(Value::Null);
            let problem = catalog::parse(mesh, &change.setting, &change.value).err();
            MeshSetupReviewItem {
                setting: change.setting.clone(),
                label,
                unchanged: current_value == change.value,
                current: current_value,
                proposed: change.value.clone(),
                reason: change.reason.clone(),
                problem,
            }
        })
        .collect();
    MeshSetupReview {
        mesh_id: mesh.id,
        summary: proposal.summary.clone(),
        proposed_at: proposal.proposed_at.clone(),
        node_id: proposal.node_id,
        items,
    }
}

pub fn review(mesh_id: i64) -> Result<Option<MeshSetupReview>, String> {
    let Some(proposal) = load_proposal(mesh_id)? else {
        return Ok(None);
    };
    let mesh = load_mesh(mesh_id)?;
    let environment = load_environment(mesh_id)?;
    Ok(Some(review_of(&mesh, &environment, &proposal)))
}

pub fn apply(
    mesh_id: i64,
    reviewed: &str,
    settings: &[String],
    writer: &dyn SettingsWriter,
) -> Result<MeshSetupApplyResult, String> {
    if settings.is_empty() {
        return Err("Choose at least one change to apply".to_string());
    }
    let _guard = PROPOSAL_LOCK.lock();
    let Some(mut proposal) = load_proposal(mesh_id)? else {
        return Err("There is no setup proposal to apply".to_string());
    };
    ensure_reviewed(&proposal, reviewed)?;
    let mesh = load_mesh(mesh_id)?;
    let mut applied = Vec::new();
    let mut failed = Vec::new();
    for setting in settings {
        let Some(change) = proposal.changes.iter().find(|c| &c.setting == setting) else {
            failed.push(MeshSetupFailure {
                setting: setting.clone(),
                error: "This change is no longer in the proposal".to_string(),
            });
            continue;
        };
        let outcome = catalog::parse(&mesh, &change.setting, &change.value)
            .and_then(|parsed| writer.write(mesh_id, &parsed));
        match outcome {
            Ok(()) => applied.push(setting.clone()),
            Err(error) => failed.push(MeshSetupFailure {
                setting: setting.clone(),
                error,
            }),
        }
    }
    proposal
        .changes
        .retain(|change| !applied.contains(&change.setting));
    let remaining = (!proposal.changes.is_empty()).then_some(proposal);
    store_proposal(mesh_id, remaining.as_ref())?;
    let review = match &remaining {
        Some(proposal) => Some(review_of(
            &load_mesh(mesh_id)?,
            &load_environment(mesh_id)?,
            proposal,
        )),
        None => None,
    };
    Ok(MeshSetupApplyResult {
        applied,
        failed,
        review,
    })
}

pub fn discard(
    mesh_id: i64,
    reviewed: &str,
    settings: Option<&[String]>,
) -> Result<Option<MeshSetupReview>, String> {
    let _guard = PROPOSAL_LOCK.lock();
    let Some(mut proposal) = load_proposal(mesh_id)? else {
        return Ok(None);
    };
    ensure_reviewed(&proposal, reviewed)?;
    match settings {
        None => proposal.changes.clear(),
        Some(settings) => proposal
            .changes
            .retain(|change| !settings.contains(&change.setting)),
    }
    let remaining = (!proposal.changes.is_empty()).then_some(proposal);
    store_proposal(mesh_id, remaining.as_ref())?;
    match remaining {
        Some(proposal) => Ok(Some(review_of(
            &load_mesh(mesh_id)?,
            &load_environment(mesh_id)?,
            &proposal,
        ))),
        None => Ok(None),
    }
}

pub fn arm_node(node_id: i64) -> Result<(), String> {
    let node = db::get_agent_node_by_id(node_id)
        .map_err(|e| format!("Agent node {node_id} is unavailable: {e}"))?;
    grants::arm(grants::Grant {
        mesh_id: node.mesh_id,
        node_id,
    });
    Ok(())
}

pub fn grant_is_live(grant: grants::Grant) -> bool {
    match db::get_agent_node_by_id(grant.node_id) {
        Ok(node) => {
            node.mesh_id == grant.mesh_id && node.status != crate::models::SessionStatus::Archived
        }
        Err(_) => false,
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
