use once_cell::sync::Lazy;
use regex::Regex;

use crate::services::claude_cloud::message::{reason, Delivery};
use crate::services::claude_cloud::pull_requests::{is_open_to_review, MeshSessions};
use crate::services::github::{GitHubClient, GitHubError, PullRequest};

pub const PROVIDER_ID: &str = "devin";
const APP_LOGIN: &str = "devin-ai-integration[bot]";
const BRANCH_PREFIX: &str = "devin/";

static LINK: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"https://app\.devin\.ai/(?:desktop/session|sessions)/([0-9a-f]{32})\b").unwrap()
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevinPullRequest {
    pub session_id: Option<String>,
    pub opened_by_app: bool,
}

pub fn session_url(id: &str) -> String {
    format!("https://app.devin.ai/sessions/{id}")
}

pub fn recognize(
    pr: &PullRequest,
    owner: &str,
    repo: &str,
    sessions: &MeshSessions,
) -> Option<DevinPullRequest> {
    if !is_open_to_review(pr, owner, repo, sessions) {
        return None;
    }
    let session_id = LINK
        .captures_iter(&pr.body)
        .last()
        .map(|found| found[1].to_string());
    let opened_by_app = pr.author == APP_LOGIN;
    let opened_for_a_person = pr.head_ref.starts_with(BRANCH_PREFIX) && session_id.is_some();
    (opened_by_app || opened_for_a_person).then_some(DevinPullRequest {
        session_id,
        opened_by_app,
    })
}

pub fn send(
    client: &GitHubClient,
    owner: &str,
    repo: &str,
    pr_number: Option<&str>,
    message: &str,
) -> Delivery {
    let Some(number) = pr_number.and_then(|number| number.parse::<i64>().ok()) else {
        return Delivery::Refused("no pull request number is recorded for this run".into());
    };
    if message.trim().is_empty() {
        return Delivery::Refused("the message is empty".into());
    }
    match client.add_issue_comment(owner, repo, number, message) {
        Ok(()) => Delivery::Sent,
        Err(error) if was_not_posted(&error) => Delivery::Refused(reason(&error.to_string())),
        Err(error) => Delivery::Unknown(reason(&error.to_string())),
    }
}

fn was_not_posted(error: &GitHubError) -> bool {
    match error {
        GitHubError::NoToken => true,
        GitHubError::Api(status, _) => (400..500).contains(status) && *status != 408,
        GitHubError::Http(error) => error.is_connect(),
        _ => false,
    }
}

#[cfg(test)]
#[path = "devin_cloud_tests.rs"]
mod tests;
