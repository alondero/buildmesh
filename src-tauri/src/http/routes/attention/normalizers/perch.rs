use super::super::common::*;
use crate::agent::session_lifecycle::{HookSignalDetail, LifecycleKind};
use serde_json::Value;
use std::path::Path;

pub(super) fn parse(value: &Value) -> Option<HookPayload> {
    HookPayload::parse_for(value, &["hook_event_name", "message"])
}

pub(super) fn classify(
    payload: &HookPayload,
    detail: HookSignalDetail,
    _count_pending: &mut dyn FnMut(&Path) -> Option<usize>,
) -> Classified {
    let detail = HookSignalDetail {
        message: payload.message.as_deref().and_then(clean_description),
        ..detail
    };
    match payload.hook_event_name.as_deref().unwrap_or_default() {
        "started" => ignore(detail),
        "working" => running(detail),
        "idle" => Classified::ready(detail),
        "blocked" => blocked(detail),
        _ => unavailable(detail),
    }
}

fn blocked(detail: HookSignalDetail) -> Classified {
    let message = detail
        .message
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let kind = if message.contains("answer") {
        LifecycleKind::QuestionRequested
    } else if message.contains("approval") {
        LifecycleKind::PermissionRequested
    } else {
        LifecycleKind::InputRequired
    };
    Classified::mark_input(HookSignalDetail {
        kind: Some(kind),
        semantic_turn: None,
        ..detail
    })
}

#[cfg(test)]
#[path = "perch_tests.rs"]
mod tests;
