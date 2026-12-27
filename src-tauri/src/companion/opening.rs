use super::{ActiveTask, CompanionFocus, CompanionTask};
use crate::coordinator::reads::clip;
use crate::db;
use serde_json::{json, Value};
use std::time::Instant;

const EARLIER_EXCHANGES: usize = 6;
const EARLIER_PROMPT_BYTES: usize = 2_000;
const EARLIER_ANSWER_BYTES: usize = 6_000;

#[derive(Debug, Clone)]
pub(super) struct Exchange {
    asked: Instant,
    prompt: String,
    answer: String,
}

fn shortened(text: &str, cap: usize) -> String {
    clip(text, cap).unwrap_or_else(|| text.to_owned())
}

pub(super) fn remember(finished: ActiveTask) -> Vec<Exchange> {
    let ActiveTask {
        snapshot,
        started,
        mut earlier,
        ..
    } = finished;
    if snapshot.mesh_id.is_some() {
        return earlier;
    }
    let answer = match (&snapshot.response, &snapshot.error) {
        (Some(response), _) => shortened(response, EARLIER_ANSWER_BYTES),
        (None, Some(error)) => format!("The task failed: {error}"),
        (None, None) => format!("The task ended without an answer ({})", snapshot.status),
    };
    earlier.push(Exchange {
        asked: started,
        prompt: shortened(&snapshot.prompt, EARLIER_PROMPT_BYTES),
        answer,
    });
    let surplus = earlier.len().saturating_sub(EARLIER_EXCHANGES);
    earlier.drain(..surplus);
    earlier
}

pub(super) fn focused(focus: CompanionFocus) -> Option<Value> {
    let node = focus
        .node_id
        .and_then(|id| db::get_agent_node_by_id(id).ok())
        .filter(|node| focus.mesh_id.is_none_or(|mesh| mesh == node.mesh_id));
    let mesh = node
        .as_ref()
        .map(|node| node.mesh_id)
        .or(focus.mesh_id)
        .and_then(|id| db::get_mesh_by_id(id).ok())?;
    let mut shown = json!({ "mesh_id": mesh.id, "mesh": mesh.name });
    if let Some(node) = node {
        shown["node_id"] = json!(node.id);
        shown["node"] = json!(node.name);
        shown["node_status"] = json!(node.status);
    }
    Some(shown)
}

pub(super) fn history(
    task: &CompanionTask,
    context: Option<String>,
    earlier: &[Exchange],
    focused: Option<Value>,
) -> Vec<Value> {
    let brief = match task.mesh_id {
        Some(mesh) => room_brief(mesh),
        None if task.relay => relay_brief(),
        None => omnibar_brief(),
    };
    let brief = if earlier.is_empty() {
        brief
    } else {
        format!("{brief} {EARLIER_NOTE}")
    };
    let mut history = vec![json!({"role":"system", "content":brief})];
    if !earlier.is_empty() {
        let exchanges: Vec<_> = earlier
            .iter()
            .map(|exchange| {
                json!({
                    "minutes_ago": exchange.asked.elapsed().as_secs() / 60,
                    "user": exchange.prompt,
                    "companion": exchange.answer,
                })
            })
            .collect();
        history.push(json!({"role":"tool", "content":{"earlier_exchanges": exchanges}}));
    }
    if let Some(focused) = focused {
        history.push(json!({"role":"tool", "content":{"user_is_looking_at": focused}}));
    }
    if let Some(context) = context {
        history.push(json!({"role":"tool", "content":context}));
    }
    history.push(json!({"role":"user", "content":task.prompt}));
    history
}

const EARLIER_NOTE: &str = "earlier_exchanges holds the last requests and your answers: treat the request as a possible follow-up to them, and read the current state again before you repeat a status from them.";

pub(super) fn omnibar_brief() -> String {
    "This conversation is the Omnibar, where the user asks about any Mesh. Your tools reach all Meshes. \
user_is_looking_at names the Mesh and node open on screen: \"this node\", \"this Mesh\" or a request that names no target means those. \
Lead with the answer in one or two sentences, then the supporting detail as a short Markdown list. \
Name every node as mesh / [name](buildmesh://node/ID), link pull requests and issues with their full URL, and state counts you verified instead of estimates. \
Report an action as done only when its result says succeeded, and name each target that was skipped or failed when it is partial."
        .to_string()
}

pub(super) fn room_brief(mesh: i64) -> String {
    format!(
        "This conversation belongs to Mesh {mesh}. All tools are scoped to that Mesh. \
You are the engineering manager for this Mesh's Agent Nodes and you report to the user, who directs the Mesh through this Channel. \
The room's recent messages follow as context, so treat the request as a follow-up to them. \
A node's message marked shortened is whole in inspect_node. \
Lead with the answer in one or two sentences, then the supporting detail as a short Markdown list. \
For progress questions, call get_room_report first and quote its node statuses and its pull request and Circuit Run counts as they are, then say what needs the user's decision. \
A closed pull request merged only when it carries merged_at. \
Link every pull request and issue with its full URL, name nodes as [name](buildmesh://node/ID), and state counts you verified instead of estimates. \
You act for the user through the action tools: file or comment on an issue, label, close or reopen one, message one or several nodes, start a Worktree Node from an issue or a prompt, start a review of a node's work, or start and control a Circuit Run. \
When the user asks for one of these, call the tool with the full draft instead of describing what you would do; the user sees the draft and confirms or cancels it in the Channel. \
When you notice a recurring problem nobody asked you to act on, say so and offer to file the issue. \
Report an action as done only when its result says succeeded, and say plainly when it was cancelled, failed or only partly done."
    )
}

pub(super) fn relay_brief() -> String {
    "This conversation is Relay, the user's overview of every Mesh. Your tools reach all Meshes. \
The last entry before the user's request is a compact baseline computed by Buildmesh: the Fleet Rollup (needs_you, stalled, active and idle Meshes), the recent promoted milestones and a digest for each active Mesh. \
Answer from that baseline when it is enough. When the request names specific Meshes or nodes, zoom in with list_nodes, inspect_node, get_node_changes, list_github_issues, list_github_prs, get_circuit_summary or get_room_report for those targets only; never walk every Mesh. \
Lead with the answer in one or two sentences, then the supporting detail as a short Markdown list grouped by Mesh. \
Name every node as mesh / [name](buildmesh://node/ID), link pull requests and issues with their full URL, and state counts you verified instead of estimates. \
You act for the user through the action tools. message_nodes, terminate_nodes and bulk_reconfigure_reviewers may name nodes from several Meshes in one call. Issue, spawn and Circuit Run tools act on one Mesh per call, so make one call per Mesh. \
The user sees each draft as a card in Relay and confirms or cancels it there. \
Report an action as done only when its result says succeeded, and name each target that was skipped or failed when it is partial."
        .to_string()
}

#[cfg(test)]
#[path = "opening_tests.rs"]
mod tests;
