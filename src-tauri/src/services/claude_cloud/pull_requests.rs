use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;

use crate::models::AgentNode;
use crate::services::github::{GitHubClient, GitHubError, PullRequest};

const CLOUD_BRANCH_PREFIX: &str = "claude/";
pub const SETTLE_TIME: Duration = Duration::from_secs(100);
const MAX_CACHED_HEADS: usize = 2_000;

static LINKS: Lazy<Mutex<HashMap<String, Option<String>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
type SeenHeads = HashMap<(i64, i64), (String, Instant)>;

static FIRST_SEEN: Lazy<Mutex<SeenHeads>> = Lazy::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Default)]
pub struct MeshSessions {
    cloud_ids: HashSet<String>,
    local_branches: HashSet<String>,
}

impl MeshSessions {
    pub fn from_nodes(nodes: &[AgentNode]) -> Self {
        let mut sessions = Self::default();
        let open = nodes
            .iter()
            .filter(|node| node.status != crate::models::SessionStatus::Archived);
        for node in open {
            if let Some(id) = cloud_session_of(node) {
                sessions.cloud_ids.insert(id.to_string());
            } else {
                sessions.local_branches.extend(node.worktree_name.clone());
                if node.source_pr.is_some() {
                    sessions.local_branches.insert(node.branch.clone());
                }
            }
        }
        sessions
    }
}

pub fn cloud_session_of(node: &AgentNode) -> Option<&str> {
    node.cli_session_id
        .as_deref()
        .filter(|id| super::is_session_id(id))
        .filter(|_| {
            crate::agent::provider::resolve_node_provider(node)
                .adapter()
                .descriptor()
                .remote_session
        })
}

fn is_same_repository(pr: &PullRequest, owner: &str, repo: &str) -> bool {
    crate::services::github::parse_owner_repo(&pr.head_repo_clone_url).is_some_and(
        |(head_owner, head_repo)| {
            head_owner.eq_ignore_ascii_case(owner) && head_repo.eq_ignore_ascii_case(repo)
        },
    )
}

pub fn is_open_to_review(
    pr: &PullRequest,
    owner: &str,
    repo: &str,
    sessions: &MeshSessions,
) -> bool {
    !pr.draft
        && !pr.head_sha.is_empty()
        && is_same_repository(pr, owner, repo)
        && !sessions.local_branches.contains(&pr.head_ref)
}

fn may_be_cloud_pr(pr: &PullRequest, owner: &str, repo: &str, sessions: &MeshSessions) -> bool {
    is_open_to_review(pr, owner, repo, sessions)
        && (pr.head_ref.starts_with(CLOUD_BRANCH_PREFIX) || !sessions.cloud_ids.is_empty())
}

fn session_link(
    client: &GitHubClient,
    owner: &str,
    repo: &str,
    pr: &PullRequest,
) -> Result<Option<String>, GitHubError> {
    if let Some(id) = super::last_session_link(&pr.body) {
        return Ok(Some(id));
    }
    let key = format!("{owner}/{repo}#{}@{}", pr.number, pr.head_sha);
    if let Some(known) = LINKS.lock().unwrap().get(&key) {
        return Ok(known.clone());
    }
    let link = client
        .pull_request_commit_messages(owner, repo, pr.number)?
        .iter()
        .rev()
        .find_map(|message| super::last_session_link(message));
    let mut links = LINKS.lock().unwrap();
    if links.len() >= MAX_CACHED_HEADS {
        links.clear();
    }
    links.insert(key, link.clone());
    Ok(link)
}

pub fn session_for_pr(
    client: &GitHubClient,
    owner: &str,
    repo: &str,
    pr: &PullRequest,
    sessions: &MeshSessions,
) -> Result<Option<String>, GitHubError> {
    if !may_be_cloud_pr(pr, owner, repo, sessions) {
        return Ok(None);
    }
    let id = session_link(client, owner, repo, pr)?;
    Ok(id.filter(|id| {
        pr.head_ref.starts_with(CLOUD_BRANCH_PREFIX) || sessions.cloud_ids.contains(id)
    }))
}

pub fn find_open_pr_of_session(
    client: &GitHubClient,
    owner: &str,
    repo: &str,
    session_id: &str,
) -> Result<Option<PullRequest>, GitHubError> {
    let mut open = client.list_open_pull_requests(owner, repo)?;
    open.retain(|pr| is_same_repository(pr, owner, repo));
    open.sort_by_key(|pr| {
        (
            super::last_session_link(&pr.body).is_none(),
            !pr.head_ref.starts_with(CLOUD_BRANCH_PREFIX),
        )
    });
    let mut unread = None;
    for pr in open {
        match session_link(client, owner, repo, &pr) {
            Ok(Some(id)) if id == session_id => return Ok(Some(pr)),
            Ok(_) => {}
            Err(error @ GitHubError::Incomplete { .. }) => unread = Some(error),
            Err(error) => return Err(error),
        }
    }
    unread.map_or(Ok(None), Err)
}

pub fn identity(number: i64, head_sha: &str) -> String {
    format!("{}{head_sha}", identity_prefix(number))
}

fn identity_prefix(number: i64) -> String {
    format!("cloud-pr:{number}:")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EarlierRun {
    pub id: i64,
    pub identity: String,
    pub finished: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NextRound {
    pub round: i32,
    pub previous_run: Option<i64>,
}

pub fn next_round(
    number: i64,
    head_sha: &str,
    max_rounds: i32,
    earlier: &[EarlierRun],
) -> Option<NextRound> {
    let prefix = identity_prefix(number);
    let runs: Vec<_> = earlier
        .iter()
        .filter(|run| run.identity.starts_with(&prefix))
        .collect();
    let reviewed = identity(number, head_sha);
    if runs
        .iter()
        .any(|run| !run.finished || run.identity == reviewed)
    {
        return None;
    }
    let round = i32::try_from(runs.len()).ok()?.saturating_add(1);
    (round <= max_rounds).then(|| NextRound {
        round,
        previous_run: runs.iter().map(|run| run.id).max(),
    })
}

fn settle(seen: &mut SeenHeads, key: (i64, i64), head_sha: &str, now: Instant) -> bool {
    match seen.get(&key) {
        Some((sha, since)) if sha == head_sha => now.duration_since(*since) >= SETTLE_TIME,
        _ => {
            if seen.len() >= MAX_CACHED_HEADS {
                let oldest = seen.iter().min_by_key(|(_, (_, since))| *since);
                if let Some(oldest) = oldest.map(|(key, _)| *key) {
                    seen.remove(&oldest);
                }
            }
            seen.insert(key, (head_sha.to_string(), now));
            false
        }
    }
}

pub fn head_is_settled(circuit_id: i64, number: i64, head_sha: &str) -> bool {
    settle(
        &mut FIRST_SEEN.lock().unwrap(),
        (circuit_id, number),
        head_sha,
        Instant::now(),
    )
}

#[cfg(test)]
#[path = "pull_requests_tests.rs"]
pub(crate) mod tests;
