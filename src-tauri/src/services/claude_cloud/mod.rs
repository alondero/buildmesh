pub mod message;
pub mod pull_requests;

use once_cell::sync::Lazy;
use regex::Regex;

pub const PROVIDER_ID: &str = "claude";
const ID: &str = r"(?:session|cse)_[A-Za-z0-9]{24,64}";

static EXACT_ID: Lazy<Regex> = Lazy::new(|| Regex::new(&format!("^{ID}$")).unwrap());
static LINK: Lazy<Regex> =
    Lazy::new(|| Regex::new(&format!(r"https://claude\.ai/code/({ID})\b")).unwrap());
static PRINTED_ID: Lazy<Regex> = Lazy::new(|| {
    Regex::new(&format!(
        r"(?:\bView:|\bOpen:|\bSession ID:|--teleport|--cloud)(?:\s|\x1b\[[0-9;?]*[A-Za-z])*(?:https://claude\.ai/code/)?({ID})[^A-Za-z0-9]"
    ))
    .unwrap()
});

const OTHER_CREDENTIALS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

pub fn removed_environment() -> impl Iterator<Item = &'static str> {
    crate::agent::provider::CLAUDE_BACKEND_ENV_VARS
        .iter()
        .chain(OTHER_CREDENTIALS)
        .copied()
}

pub fn is_session_id(value: &str) -> bool {
    EXACT_ID.is_match(value)
}

pub fn session_url(id: &str) -> String {
    format!("https://claude.ai/code/{id}")
}

pub fn last_session_link(text: &str) -> Option<String> {
    LINK.captures_iter(text)
        .last()
        .map(|found| found[1].to_string())
}

pub const SESSION_ID_EXTRACTOR: crate::session_capture::SessionIdExtractor =
    crate::session_capture::SessionIdExtractor {
        extract: printed_session_id,
        tail_cap: 256,
    };

pub fn printed_session_id(output: &str) -> Option<&str> {
    PRINTED_ID
        .captures(output)
        .and_then(|found| found.get(1))
        .map(|id| id.as_str())
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
