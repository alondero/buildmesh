//! Harness-owned observation strategies. Dispatch uses the trusted node provider;
//! unknown harnesses never fall back to another harness's payload mapping.
mod agy;
mod claude;
mod cline;
mod codex;
mod cursor;
mod devin;
mod grok;
mod kimi;
mod mcode;
mod opencode;
mod perch;

use super::common::*;
use serde_json::Value;
use std::path::Path;

type ClassifyHook = fn(
    &HookPayload,
    crate::agent::session_lifecycle::HookSignalDetail,
    &mut dyn FnMut(&Path) -> Option<usize>,
) -> Classified;

struct Normalizer {
    parse: fn(&Value) -> Option<HookPayload>,
    classify: ClassifyHook,
}

fn classify_commandcode(
    payload: &HookPayload,
    detail: crate::agent::session_lifecycle::HookSignalDetail,
    _count_pending: &mut dyn FnMut(&Path) -> Option<usize>,
) -> Classified {
    match payload.event().as_str() {
        "stop" => Classified::ready(detail),
        "sessionstart" => ignore(detail),
        _ => unavailable(detail),
    }
}

const CLAUDE_CODE_PROVIDERS: &[&str] = &["claude", "claude_code", "anthropic"];

fn dispatch(provider: &str) -> Option<Normalizer> {
    Some(match provider {
        provider if CLAUDE_CODE_PROVIDERS.contains(&provider) => Normalizer {
            parse: claude::parse,
            classify: claude::classify,
        },
        "codex" => Normalizer {
            parse: codex::parse,
            classify: codex::classify,
        },
        "commandcode" => Normalizer {
            parse: claude::parse,
            classify: classify_commandcode,
        },
        "cline" => Normalizer {
            parse: cline::parse,
            classify: cline::classify,
        },
        "cursor" => Normalizer {
            parse: cursor::parse,
            classify: cursor::classify,
        },
        "grok" => Normalizer {
            parse: grok::parse,
            classify: grok::classify,
        },
        "kimi" => Normalizer {
            parse: kimi::parse,
            classify: kimi::classify,
        },
        "mcode" => Normalizer {
            parse: mcode::parse,
            classify: mcode::classify,
        },
        "agy" => Normalizer {
            parse: agy::parse,
            classify: agy::classify,
        },
        "opencode" | "opencode2" => Normalizer {
            parse: opencode::parse,
            classify: opencode::classify,
        },
        "devin" => Normalizer {
            parse: devin::parse,
            classify: devin::classify,
        },
        "perch" => Normalizer {
            parse: perch::parse,
            classify: perch::classify,
        },
        _ => return None,
    })
}

#[cfg(test)]
pub(super) fn parse(value: &Value, provider: &str) -> Option<HookPayload> {
    (dispatch(provider)?.parse)(value)
}

pub(super) struct Normalized {
    pub payload: Option<HookPayload>,
    pub classified: Classified,
    pub semantic: Option<SemanticTurn>,
    pub session_id: Option<String>,
    pub native_hook: Option<crate::services::circuit_worker::native_hooks::NativeHook>,
}

impl Default for Normalized {
    fn default() -> Self {
        Self {
            payload: None,
            classified: unavailable(Default::default()),
            semantic: None,
            session_id: None,
            native_hook: None,
        }
    }
}

fn known_hookless(provider: &str) -> bool {
    crate::models::Provider::try_from_db_str(provider).is_some_and(|provider| {
        matches!(
            provider.adapter().descriptor().attention_capability,
            crate::agent::capabilities::AttentionCapability::None
        )
    })
}

fn carries_another_programs_session(payload: &HookPayload, provider: &str) -> bool {
    CLAUDE_CODE_PROVIDERS.contains(&provider)
        && payload
            .session_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty())
        && hook_session_id_from_payload(payload, provider).is_none()
}

pub(super) fn normalize(
    raw: Option<&Value>,
    provider: &str,
    count_pending: impl FnOnce(&Path) -> Option<usize>,
) -> Normalized {
    let Some(normalizer) = dispatch(provider) else {
        if known_hookless(provider) {
            tracing::info!(
                provider,
                "attention webhook dropped: harness has no attention hook contract"
            );
            return Normalized {
                classified: ignore(Default::default()),
                ..Default::default()
            };
        }
        return Normalized::default();
    };
    let mut payload = raw.and_then(normalizer.parse);
    if payload
        .as_ref()
        .is_some_and(|payload| carries_another_programs_session(payload, provider))
    {
        tracing::info!(
            provider,
            rejected_session_id = payload.as_ref().and_then(|payload| payload.session_id.as_deref()),
            "attention webhook dropped: its session id is not this harness's (a program the agent launched inherited the node's hook environment)"
        );
        return Normalized {
            classified: ignore(Default::default()),
            ..Default::default()
        };
    }
    let mut count_pending = Some(count_pending);
    let classified = match payload.as_ref().filter(|p| **p != HookPayload::default()) {
        Some(payload) => (normalizer.classify)(payload, detail(payload, provider), &mut |path| {
            count_pending.take().and_then(|count| count(path))
        }),
        None => unavailable(Default::default()),
    };
    if !classified.validated {
        // An unrecognized observation may request review, but cannot alter turn,
        // question or child correlation state using another harness's vocabulary.
        payload = None;
    }
    let semantic = payload.as_ref().and_then(semantic_turn);
    let session_id = payload
        .as_ref()
        .and_then(|p| hook_session_id_from_payload(p, provider));
    // Native receipts have their own strict ownership contract; malformed ordinary
    // callbacks cannot create a receipt or mutate Circuit state.
    let native_hook = payload.as_ref().and(raw).and_then(|value| {
        crate::circuit::strategy::for_recorded_adapter(Some(provider)).parse_hook(value)
    });
    Normalized {
        payload,
        classified,
        semantic,
        session_id,
        native_hook,
    }
}

/// AGY's tool-hook payloads name no event, so its question hooks put the event
/// in their URL (`?event=`). Only those two events are taken from it, and never
/// over a name the payload carries itself.
pub(super) fn name_event_from_url(
    raw: Option<Value>,
    provider: &str,
    query: Option<&str>,
) -> Option<Value> {
    let mut raw = raw?;
    let event = query
        .into_iter()
        .flat_map(|query| query.split('&'))
        .find_map(|pair| pair.strip_prefix("event="))
        .filter(|event| matches!(*event, "PreToolUse" | "PostToolUse"));
    if let (Some(event), Some(object)) = (event.filter(|_| provider == "agy"), raw.as_object_mut())
    {
        if !["hookEventName", "hook_event_name", "hookName"]
            .iter()
            .any(|key| object.contains_key(*key))
        {
            object.insert("hookEventName".into(), event.into());
        }
    }
    Some(raw)
}

/// A turn that ended on an unanswered question is waiting for the user, not
/// finished. Only a Stop that would otherwise publish Ready consults the
/// harness transcript; `waiting` returns the question text when one is open.
pub(super) fn reconcile_waiting_question(
    mut normalized: Normalized,
    waiting: impl FnOnce() -> Option<String>,
) -> Normalized {
    let is_stop = normalized
        .payload
        .as_ref()
        .is_some_and(|payload| payload.event() == "stop");
    if !is_stop || normalized.classified.decision != Decision::Ready {
        return normalized;
    }
    if let Some(question) = waiting() {
        let detail = normalized.classified.detail.clone();
        normalized.classified =
            Classified::mark_input(crate::agent::session_lifecycle::HookSignalDetail {
                kind: Some(crate::agent::session_lifecycle::LifecycleKind::QuestionRequested),
                message: clean_description(&question).or(detail.message.clone()),
                semantic_turn: None,
                ..detail
            });
        normalized.semantic = None;
    }
    normalized
}

pub(super) fn reconciliation_session_id(
    raw: Option<&Value>,
    provider: &str,
    stored: &str,
) -> String {
    // MiniMax can deliver its first Stop before identity capture. The route has
    // already resolved its unique live workspace owner, and still fences the
    // generation and conditional identity write before applying this observation.
    if provider == "mcode" && stored.is_empty() {
        return raw
            .and_then(mcode::parse)
            .and_then(|payload| hook_session_id_from_payload(&payload, provider))
            .unwrap_or_default();
    }
    stored.to_owned()
}

pub(super) fn resolve_node(
    addressed: Option<crate::models::AgentNode>,
    raw: Option<&Value>,
    generic_mcode: bool,
    resolve_mcode: impl FnOnce(&str, &str) -> Result<Option<crate::models::AgentNode>, rusqlite::Error>,
) -> Result<Option<crate::models::AgentNode>, rusqlite::Error> {
    let payload = raw.and_then(mcode::parse);
    mcode::resolve_attention_node(addressed, payload.as_ref(), generic_mcode, resolve_mcode)
}

pub(super) use codex::ASYNC_QUESTION_TOOL as CODEX_ASYNC_QUESTION_TOOL;
#[cfg(test)]
pub(super) use mcode::resolve_attention_node;

#[cfg(test)]
fn replay(provider: &str, corpus: &str) {
    let cases: Value = serde_json::from_str(corpus).unwrap();
    for case in cases.as_array().unwrap() {
        let body = case
            .get("body")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| case["payload"].to_string());
        let value: Option<Value> = serde_json::from_str(&body).ok();
        let result = normalize(value.as_ref(), provider, |_| {
            case.get("pending")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
        })
        .classified;
        assert_eq!(
            format!("{:?}", result.decision),
            case["decision"].as_str().unwrap(),
            "{provider}: {}",
            case["name"]
        );
        assert_eq!(
            serde_json::to_value(result.detail.kind).unwrap(),
            case["kind"],
            "{provider}: {}",
            case["name"]
        );
        assert_eq!(
            serde_json::to_value(result.detail.signal_health).unwrap(),
            case["health"],
            "{provider}: {}",
            case["name"]
        );
    }
}

/// Resolve profiles and composite spawn options without the database executor's
/// legacy Anthropic fallback. Unknown hook strategies must stay unknown.
pub(super) fn provider_for(stored: &str) -> String {
    let selected = crate::preferences::launch_configurations::selection_option(stored)
        .unwrap_or_else(|_| stored.to_owned());
    provider_for_selection(&selected, |harness| {
        crate::preferences::harness_profiles()
            .into_iter()
            .find(|profile| profile.id == harness)
            .map(|profile| profile.harness)
    })
}

fn provider_for_selection(
    selected: &str,
    profile_harness: impl FnOnce(&str) -> Option<String>,
) -> String {
    let option = crate::agent::provider::SpawnOptionId::from(selected);
    let harness = option.harness_id();
    let executor = profile_harness(harness).unwrap_or_else(|| harness.to_owned());
    crate::models::Provider::try_from_db_str(&executor)
        .map(|provider| provider.adapter().id().to_owned())
        .unwrap_or(executor)
}

#[cfg(test)]
#[path = "resolution_tests.rs"]
mod tests;
