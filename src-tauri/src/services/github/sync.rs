//! Shared GitHub fetch policy for the Issues and Pull Requests probes.
//!
//! Host-owned: the token and HTTP client live here. Mesh-owned owner/repo
//! pairs are arguments on the resource methods, not state in this module.
//!
//! [`refresh_decision`] and [`combine_live_and_cache`] are the shared TTL,
//! in-flight coalescing, and live-over-cache rules both probes must use if
//! a snapshot store is added. Live list methods fetch every time today.

use reqwest::blocking::Client;
use reqwest::header::{ACCEPT, AUTHORIZATION, USER_AGENT};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::process_util::command_no_window;
use crate::services::http_client::blocking_client_builder;

/// Error type for GitHub API operations
#[derive(Debug)]
pub enum GitHubError {
    NoToken,
    Http(reqwest::Error),
    Api(u16, String),
    /// `POST /repos/{o}/{r}/issues/{n}/labels` rejected the label because
    /// it doesn't exist on the repo (GitHub returns 422 with
    /// `{"message":"Label does not exist"}` in that case). The string is
    /// the label name as the caller passed it so the UI can render a
    /// precise remediation toast ("Label `buildmesh:run` doesn't exist
    /// on the repo — create it on GitHub first."). The endpoint is
    /// POST-only — DELETE on `/labels/{name}` returns 404 for a missing
    /// label, which collapses to a no-op success there.
    LabelNotFound(String),
    /// A multi-page read stopped early (page budget, cancellation, or GitHub's
    /// 1,000-result search ceiling) and the caller required the *whole* feed
    /// rather than a partial one. Reconciliation ingest (Autopilot / Circuits)
    /// is the only such caller: acting on a truncated trigger set would
    /// silently skip work. Read-only consumers get a
    /// `Page` with `completeness` instead — see `pagination::require_complete_read`.
    Incomplete {
        /// What was being read (e.g. `"open issues labelled buildmesh:run"`).
        what: String,
        /// Why it stopped short.
        reason: super::pagination::GitHubIncompleteReason,
        /// Items that did arrive.
        returned: i64,
        /// GitHub's own count for the query, when it reports one.
        reported_total: Option<i64>,
    },
}

impl std::fmt::Display for GitHubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GitHubError::NoToken => write!(f, "No GitHub token found. Set GITHUB_TOKEN env var or authenticate with `gh auth login`."),
            GitHubError::Http(e) => write!(f, "HTTP error: {}", e),
            GitHubError::Api(status, msg) => write!(f, "GitHub API error ({}): {}", status, msg),
            GitHubError::LabelNotFound(label) => write!(f, "Label `{}` doesn't exist on the repo — create it on GitHub first", label),
            GitHubError::Incomplete { what, reason, returned, reported_total } => {
                let of_total = match reported_total {
                    Some(total) => format!(" of {total} matches"),
                    None => String::new(),
                };
                write!(
                    f,
                    "Incomplete GitHub read of {what}: got {returned} items{of_total}, stopping at {reason:?}. \
                     Treat this as a partial feed, not the full list — narrow the query if it must be complete."
                )
            }
        }
    }
}

impl std::error::Error for GitHubError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            GitHubError::Http(e) => Some(e),
            _ => None,
        }
    }
}

impl From<reqwest::Error> for GitHubError {
    fn from(e: reqwest::Error) -> Self {
        GitHubError::Http(e)
    }
}

/// Max time to establish a TCP+TLS connection to the GitHub API.
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Max time for a whole request (connect + send + receive body). Without a
/// finite bound here, a half-open connection (laptop sleep/resume, dropped
/// Wi-Fi) parks the calling thread *forever* — the probe UI spins endlessly
/// and the thread never frees. The command layer offloads these calls onto
/// the blocking pool (`crate::commands::run_blocking`), so the bound protects
/// a blocking-pool thread rather than a tokio worker; either way an unbounded
/// call is a resource leak — see the overnight-freeze investigation.
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Per-request timeout for **mutating** GitHub calls
/// ([`GitHubClient::create_pull_request_idempotent`], [`GitHubClient::merge_pull_request`]).
///
/// Read-side calls use `HTTP_REQUEST_TIMEOUT` (30s, bounded by GitHub's
/// pagination). Write-side calls can run 60–90s on a congested network
/// (CI hook initialisation, status checks); a 30s cap would abort
/// slow-but-progressing writes and force a retry, risking a duplicate PR
/// (issue #762). 180s is generous headroom while the 10s connect-timeout
/// keeps a hard network failure prompt.
///
/// **Idempotency (issue #771).** Slow-but-progressing writes that time out
/// client-side may have already succeeded server-side. The
/// `create_pull_request_idempotent` helper recovers a duplicate-create
/// 422 by re-querying `find_open_pr_for_branch`.
pub(super) const HTTP_WRITE_REQUEST_TIMEOUT: Duration = Duration::from_secs(180);

/// Build the blocking HTTP client with bounded timeouts. Extracted as a seam
/// so the timeout wiring is regression-tested against a never-responding
/// server (`github_client_request_times_out_when_server_never_responds`).
fn build_http_client(
    connect_timeout: Duration,
    request_timeout: Duration,
) -> Result<Client, reqwest::Error> {
    blocking_client_builder()
        .connect_timeout(connect_timeout)
        .timeout(request_timeout)
        .build()
}

static SHARED_HTTP_CLIENT: LazyLock<Arc<Client>> = LazyLock::new(|| {
    Arc::new(
        build_http_client(HTTP_CONNECT_TIMEOUT, HTTP_REQUEST_TIMEOUT)
            .expect("the shared GitHub HTTP client must build"),
    )
});

fn shared_http_client_arc() -> Arc<Client> {
    Arc::clone(&SHARED_HTTP_CLIENT)
}

fn shared_http_client() -> Client {
    (*shared_http_client_arc()).clone()
}

/// Default GitHub REST/GraphQL API base. Overridable in tests via
/// `GitHubClient::for_test` (fake-server request-counter tests for issue
/// #1529) — production always uses this value through `GitHubClient::new()`.
const DEFAULT_API_BASE: &str = "https://api.github.com";

/// A lightweight GitHub API client.
pub struct GitHubClient {
    pub(super) client: Client,
    pub(super) token: String,
    /// API base without trailing slash (e.g. `https://api.github.com` in
    /// prod, `http://127.0.0.1:<port>` in fake-server tests). All REST paths
    /// are joined onto this; GraphQL appends `/graphql`. Stored (rather
    /// than read from env per-call) so tests can point one client at a fake
    /// server without process-global env races.
    base_url: String,
    /// Set by [`GitHubClient::cancel`] and polled by the page walk *before*
    /// each request. Shared via `Arc` so a caller holding only a `&client`
    /// can stop an in-flight multi-page read; without it a cancelled read
    /// would keep spending API calls until the page budget ran out.
    cancelled: Arc<AtomicBool>,
}

impl GitHubClient {
    /// Create a new client, resolving the token from environment or gh config.
    pub fn new() -> Result<Self, GitHubError> {
        let token = shared_token_cache().resolve()?;
        Self::with_token_and_base(token, DEFAULT_API_BASE)
    }

    /// Build a client from an explicit token + API base. The base is
    /// normalised (trailing `/` trimmed) so `rest_url("/repos/...")` joins
    /// correctly whether the caller passes `...com` or `...com/`.
    pub fn with_token_and_base(token: String, base_url: &str) -> Result<Self, GitHubError> {
        Ok(Self {
            client: shared_http_client(),
            token,
            base_url: base_url.trim_end_matches('/').to_string(),
            cancelled: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Test-only constructor: explicit base URL + token, no env/gh-config
    /// resolution. Used by the issue-#1529 fake-server tests that assert
    /// O(pages) request counts — each test spins its own loopback server
    /// and points one client at it.
    #[cfg(test)]
    pub fn for_test(base_url: &str, token: &str) -> Result<Self, GitHubError> {
        Self::with_token_and_base(token.to_string(), base_url)
    }

    /// Join a REST path (leading `/`) onto the configured base.
    pub(super) fn rest_url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    /// GraphQL endpoint for the configured base (`<base>/graphql`).
    pub(super) fn graphql_url(&self) -> String {
        format!("{}/graphql", self.base_url)
    }

    pub(super) fn post_graphql_repository<R, V>(
        &self,
        query: &str,
        variables: &V,
        owner: &str,
        repo: &str,
    ) -> Result<(R, Option<String>), GitHubError>
    where
        R: serde::de::DeserializeOwned,
        V: serde::Serialize,
    {
        #[derive(serde::Serialize)]
        struct GraphQLRequest<'a, V> {
            query: &'a str,
            variables: &'a V,
        }

        let body = GraphQLRequest { query, variables };
        let url = self.graphql_url();
        let resp = self
            .client
            .post(&url)
            .header(AUTHORIZATION, format!("Bearer {}", self.token))
            .header(USER_AGENT, "buildmesh")
            .header(ACCEPT, "application/vnd.github+json")
            .json(&body)
            .send()?;

        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().unwrap_or_default();
            return Err(rest_failure(status, text));
        }

        let parsed: GraphQLRepositoryResponse<R> = resp.json().map_err(GitHubError::Http)?;
        let joined_errors: Option<String> = parsed.errors.as_ref().and_then(|errors| {
            if errors.is_empty() {
                None
            } else {
                Some(
                    errors
                        .iter()
                        .map(|e| e.message.as_str())
                        .collect::<Vec<_>>()
                        .join("; "),
                )
            }
        });
        let data = parsed.data.ok_or_else(|| {
            GitHubError::Api(
                status.as_u16(),
                joined_errors
                    .clone()
                    .unwrap_or_else(|| "GitHub GraphQL returned no data".to_string()),
            )
        })?;
        graphql_repository_or_error(data.repository, joined_errors, status.as_u16(), owner, repo)
    }

    /// Verify the token is valid by calling GET /user.
    pub fn check_auth(&self) -> bool {
        let url = self.rest_url("/user");
        let resp = self
            .client
            .get(&url)
            .header(AUTHORIZATION, format!("Bearer {}", self.token))
            .header(USER_AGENT, "buildmesh")
            .header(ACCEPT, "application/vnd.github+json")
            .send();

        match resp {
            Ok(r) => {
                if r.status() == reqwest::StatusCode::UNAUTHORIZED {
                    shared_token_cache().invalidate_if_matches(&self.token);
                }
                r.status().is_success()
            }
            Err(_) => false,
        }
    }

    /// Ask an in-flight multi-page read to stop after the page it is currently
    /// on. The page walk polls [`Self::is_cancelled`] before every request, so
    /// the returned [`Page`](super::pagination::Page) holds whatever arrived
    /// so far and reports
    /// [`GitHubIncompleteReason::Cancelled`](super::pagination::GitHubIncompleteReason::Cancelled).
    /// One-shot and idempotent: a client is single-use per read today, so there
    /// is no reset, and a second `cancel()` is a no-op rather than an error.
    // No production caller requests a cancellation yet — the command that
    // would hold a client across a cancellable UI read lives in
    // `commands::pr`, outside this module. The *mechanism* is live though:
    // the page walk polls `is_cancelled()` on every request, so deleting this
    // setter would turn that production poll into a tautology and strand
    // `GitHubIncompleteReason::Cancelled`. The trigger lands with that
    // command (issue #2450).
    #[allow(dead_code)]
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    /// Whether [`Self::cancel`] has been asked to stop this read.
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// Run a `/search/issues` query to completion and parse the
    /// `{items, total_count, incomplete_results}` envelope on every page.
    ///
    /// Shared by the labelled issue/PR ingest queries (issue #482 / #1208) so
    /// the hand-rolled query encoding lives in exactly one place — see
    /// [`encode_search_query`]. Pagination and the search-result ceiling are
    /// the adapter's job ([`super::pagination`]); callers that must not act on
    /// a partial feed run the result through
    /// [`require_complete_read`](super::pagination::require_complete_read).
    pub(super) fn search_issues<T, K, F>(
        &self,
        query: &str,
        key_of: F,
    ) -> Result<super::pagination::Page<T>, GitHubError>
    where
        T: serde::de::DeserializeOwned,
        K: Eq + std::hash::Hash,
        F: Fn(&T) -> K,
    {
        let url = self.rest_url(&format!(
            "/search/issues?q={}&per_page={}",
            encode_search_query(query),
            super::pagination::DEFAULT_PER_PAGE
        ));
        self.search_all_pages(&url, &Default::default(), key_of)
    }
}

/// Percent-encode a GitHub search query for the `q=` parameter. Spaces become
/// `+` (GitHub's own query form); `"`, `#`, and `&` are percent-encoded so a
/// label name containing one cannot terminate the qualifier early. Shared by
/// every search path so the encoding cannot drift between callers.
pub(super) fn encode_search_query(query: &str) -> String {
    query
        .chars()
        .map(|c| match c {
            ' ' => "+".to_string(),
            '"' => "%22".to_string(),
            '#' => "%23".to_string(),
            '&' => "%26".to_string(),
            other => other.to_string(),
        })
        .collect()
}

const TOKEN_CACHE_TTL: Duration = Duration::from_secs(300);

struct TokenSlot {
    stamp: Instant,
    value: Option<String>,
    flight: Option<Arc<TokenFlight>>,
}

#[derive(Default)]
struct TokenFlight {
    outcome: Mutex<Option<Result<String, ()>>>,
    done: Condvar,
}

impl TokenFlight {
    fn wait(&self) -> Result<String, GitHubError> {
        let mut outcome = lock_ignoring_poison(&self.outcome);
        loop {
            if let Some(result) = outcome.as_ref() {
                return match result {
                    Ok(token) => Ok(token.clone()),
                    Err(()) => Err(GitHubError::NoToken),
                };
            }
            outcome = self
                .done
                .wait(outcome)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

fn lock_ignoring_poison<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct TokenCacheInner {
    slot: Mutex<TokenSlot>,
    now_fn: Box<dyn Fn() -> Instant + Send + Sync>,
    resolve_fn: Box<dyn Fn() -> Result<String, GitHubError> + Send + Sync>,
}

struct TokenGuard<'a> {
    inner: &'a TokenCacheInner,
    flight: &'a Arc<TokenFlight>,
    result: Option<Result<String, ()>>,
}

impl Drop for TokenGuard<'_> {
    fn drop(&mut self) {
        let outcome = self.result.clone().unwrap_or(Err(()));
        {
            let mut slot = lock_ignoring_poison(&self.inner.slot);
            if slot
                .flight
                .as_ref()
                .is_some_and(|flight| Arc::ptr_eq(flight, self.flight))
            {
                if let Ok(token) = &outcome {
                    slot.stamp = (self.inner.now_fn)();
                    slot.value = Some(token.clone());
                }
                slot.flight = None;
            }
        }
        *lock_ignoring_poison(&self.flight.outcome) = Some(outcome);
        self.flight.done.notify_all();
    }
}

#[derive(Clone)]
struct TokenCache(Arc<TokenCacheInner>);

impl TokenCache {
    fn new_inner(
        expired: Instant,
        now_fn: Box<dyn Fn() -> Instant + Send + Sync>,
        resolve_fn: Box<dyn Fn() -> Result<String, GitHubError> + Send + Sync>,
    ) -> Self {
        Self(Arc::new(TokenCacheInner {
            slot: Mutex::new(TokenSlot {
                stamp: expired,
                value: None,
                flight: None,
            }),
            now_fn,
            resolve_fn,
        }))
    }

    fn new() -> Self {
        let expired = Instant::now()
            .checked_sub(TOKEN_CACHE_TTL + Duration::from_secs(1))
            .unwrap_or_else(Instant::now);
        Self::new_inner(
            expired,
            Box::new(Instant::now),
            Box::new(resolve_token_uncached),
        )
    }

    fn resolve(&self) -> Result<String, GitHubError> {
        let flight = {
            let mut slot = lock_ignoring_poison(&self.0.slot);
            let fresh = slot.value.is_some()
                && (self.0.now_fn)()
                    .checked_duration_since(slot.stamp)
                    .unwrap_or_default()
                    < TOKEN_CACHE_TTL;
            if fresh {
                return Ok(slot.value.clone().expect("fresh slot has a value"));
            }
            if let Some(flight) = slot.flight.clone() {
                flight
            } else {
                let flight = Arc::new(TokenFlight::default());
                slot.flight = Some(Arc::clone(&flight));
                drop(slot);
                return self.lead_resolve(&flight);
            }
        };
        flight.wait()
    }

    fn lead_resolve(&self, flight: &Arc<TokenFlight>) -> Result<String, GitHubError> {
        let mut guard = TokenGuard {
            inner: &self.0,
            flight,
            result: None,
        };
        let outcome = match (self.0.resolve_fn)() {
            Ok(token) => Ok(token),
            Err(_) => Err(()),
        };
        guard.result = Some(outcome.clone());
        match outcome {
            Ok(token) => Ok(token),
            Err(()) => Err(GitHubError::NoToken),
        }
    }

    fn invalidate(&self) {
        let mut slot = lock_ignoring_poison(&self.0.slot);
        slot.value = None;
        slot.stamp = (self.0.now_fn)()
            .checked_sub(TOKEN_CACHE_TTL + Duration::from_secs(1))
            .unwrap_or_else(|| (self.0.now_fn)());
    }

    fn invalidate_if_matches(&self, token: &str) {
        let mut slot = lock_ignoring_poison(&self.0.slot);
        if slot.value.as_deref() == Some(token) {
            slot.value = None;
            slot.stamp = (self.0.now_fn)()
                .checked_sub(TOKEN_CACHE_TTL + Duration::from_secs(1))
                .unwrap_or_else(|| (self.0.now_fn)());
        }
    }
}

fn shared_token_cache() -> &'static TokenCache {
    static CACHE: LazyLock<TokenCache> = LazyLock::new(TokenCache::new);
    &CACHE
}

fn resolve_token_uncached() -> Result<String, GitHubError> {
    // 1. Try GITHUB_TOKEN env var
    if let Ok(token) = std::env::var("GITHUB_TOKEN") {
        if !token.is_empty() {
            return Ok(token);
        }
    }

    // 2. Try GH_TOKEN env var (gh CLI also respects this)
    if let Ok(token) = std::env::var("GH_TOKEN") {
        if !token.is_empty() {
            return Ok(token);
        }
    }

    // 3. Try to read from gh CLI config file
    if let Some(token) = read_gh_config_token() {
        return Ok(token);
    }

    // 4. Fall back to `gh auth token` which retrieves from secure storage (keyring/credential manager)
    if let Some(token) = run_gh_auth_token() {
        return Ok(token);
    }

    Err(GitHubError::NoToken)
}

/// Wall-clock timeout for the `gh auth token` shell-out. The CLI typically
/// returns in <100ms (it reads from keyring/credential manager on disk);
/// 5s is generous headroom for a slow disk while still bounding
/// "filesystem hung" → resource leak on the blocking pool (issue #762).
const GH_AUTH_TOKEN_TIMEOUT: Duration = Duration::from_secs(5);

/// Retrieve token via `gh auth token` (works when token is in secure storage).
///
/// **Timeout (issue #762):** the previous implementation called
/// `Command::output()` with no bound. If the `gh` subprocess hung (waiting
/// on a stuck keyring prompt, paused WSL interop, etc.) the calling
/// blocking-pool thread leaked indefinitely. The `GH_AUTH_TOKEN_TIMEOUT`
/// bound kills the child and returns `None` so the caller falls through
/// to its `Err(GitHubError::NoToken)` error path — same observable
/// behaviour as a missing-token user, which the UI already handles.
fn run_gh_auth_token() -> Option<String> {
    let mut cmd = command_no_window("gh");
    cmd.args(["auth", "token"]);
    let output =
        crate::process_util::run_command_with_timeout(cmd, "gh auth token", GH_AUTH_TOKEN_TIMEOUT)
            .ok()?;

    if !output.status.success() {
        return None;
    }

    let token = String::from_utf8(output.stdout).ok()?.trim().to_string();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

/// Read the oauth_token from gh CLI's hosts.yml config file.
fn read_gh_config_token() -> Option<String> {
    let config_paths = gh_config_paths();

    for path in config_paths {
        if let Ok(content) = std::fs::read_to_string(&path) {
            // Parse the YAML manually (avoid adding a full YAML crate dependency).
            // The format is:
            // github.com:
            //     oauth_token: gho_XXXX
            //     ...
            // or the newer format:
            // github.com:
            //     user: ...
            //     oauth_token: gho_XXXX
            if let Some(token) = parse_gh_hosts_yaml(&content) {
                return Some(token);
            }
        }
    }
    None
}

/// Get candidate paths for gh CLI hosts.yml.
fn gh_config_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();

    // XDG / standard config dir
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        paths.push(PathBuf::from(xdg).join("gh").join("hosts.yml"));
    }

    // HOME-based (macOS / Linux)
    if let Ok(home) = std::env::var("HOME") {
        paths.push(
            PathBuf::from(&home)
                .join(".config")
                .join("gh")
                .join("hosts.yml"),
        );
    }

    // Windows: %APPDATA%
    if let Ok(appdata) = std::env::var("APPDATA") {
        paths.push(PathBuf::from(appdata).join("GitHub CLI").join("hosts.yml"));
    }

    paths
}

/// Parse the oauth_token for github.com from gh's hosts.yml content.
/// Handles both old format (oauth_token as direct field) and the simple YAML structure.
fn parse_gh_hosts_yaml(content: &str) -> Option<String> {
    let mut in_github_section = false;

    for line in content.lines() {
        let trimmed = line.trim();

        // Check for the github.com section header
        if trimmed == "github.com:" || trimmed == "\"github.com\":" {
            in_github_section = true;
            continue;
        }

        // If we hit another top-level key (not indented), exit the section
        if in_github_section
            && !line.starts_with(' ')
            && !line.starts_with('\t')
            && !trimmed.is_empty()
        {
            break;
        }

        if in_github_section {
            // Look for oauth_token field
            if let Some(rest) = trimmed.strip_prefix("oauth_token:") {
                let token = rest.trim().trim_matches('"').trim_matches('\'');
                if !token.is_empty() {
                    return Some(token.to_string());
                }
            }
        }
    }
    None
}

/// Parse owner/repo from a GitHub remote URL.
/// Handles both HTTPS (https://github.com/owner/repo) and SSH (git@github.com:owner/repo) formats.
pub fn parse_owner_repo(url: &str) -> Option<(String, String)> {
    let rest = url
        .strip_prefix("https://github.com/")
        .or_else(|| url.strip_prefix("git@github.com:"))?;

    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
        let repo = parts[1].trim_end_matches(".git");
        Some((parts[0].to_string(), repo.to_string()))
    } else {
        None
    }
}

/// `owner/repo` from any github.com remote form the clone flow accepts, adding
/// the `ssh://git@github.com/owner/repo` shape on top of what
/// [`parse_owner_repo`] understands. Kept private to the clone flow: that
/// helper's callers read existing `origin` remotes, which are either HTTPS or
/// scp-style SSH, so widening its contract would change their behaviour too.
fn parse_github_owner_repo(input: &str) -> Option<(String, String)> {
    if let Some(pair) = parse_owner_repo(input) {
        return Some(pair);
    }
    let rest = input.strip_prefix("ssh://git@github.com/")?;
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
        Some((
            parts[0].to_string(),
            parts[1].trim_end_matches(".git").to_string(),
        ))
    } else {
        None
    }
}

/// A GitHub repository resolved from user input in the "clone" flow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneTarget {
    /// Canonical URL handed to `git clone`, rebuilt from the parsed owner/repo.
    /// The user's input is never forwarded verbatim: a pasted subpath
    /// (`…/owner/repo/tree/main`, `owner/repo/extra`) would otherwise reach
    /// `git clone` and fail at runtime. The SSH flavour the user typed
    /// (`git@…` vs `ssh://…`) is preserved.
    pub url: String,
    /// Repository name, `.git` suffix stripped. Also the destination folder
    /// name and the default mesh name.
    pub repo: String,
}

/// Resolve user input into a `git clone` target.
///
/// Accepts the `owner/repo` shorthand and the github.com remote forms
/// [`parse_owner_repo`] understands. Returns `None` for anything else so the
/// command layer can surface a precise "enter owner/repo or a GitHub URL"
/// error rather than guessing at a host.
pub fn parse_clone_input(input: &str) -> Option<CloneTarget> {
    let trimmed = input.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }

    if let Some((owner, repo)) = parse_github_owner_repo(trimmed) {
        if !is_valid_repo_name(&repo) {
            return None;
        }
        // Rebuild the URL from the parsed pair for every form, so all three
        // accepted grammars behave identically and no unparsed tail reaches git.
        let url = if trimmed.starts_with("ssh://") {
            format!("ssh://git@github.com/{owner}/{repo}.git")
        } else if trimmed.starts_with("git@") {
            format!("git@github.com:{owner}/{repo}.git")
        } else {
            format!("https://github.com/{owner}/{repo}.git")
        };
        return Some(CloneTarget { url, repo });
    }

    // Bare `owner/repo`. Reject anything that still looks like a URL or path
    // (scheme, backslash, whitespace) so a typo'd host is an error instead of
    // being laundered into a "github.com/…" clone.
    let mut segments = trimmed.split('/');
    let (Some(owner), Some(repo), None) = (segments.next(), segments.next(), segments.next())
    else {
        return None;
    };
    let owner = owner.trim();
    let repo = repo.trim().trim_end_matches(".git");
    if owner.is_empty()
        || !is_valid_repo_name(repo)
        || trimmed.contains(':')
        || trimmed.contains('\\')
        || trimmed.contains(char::is_whitespace)
    {
        return None;
    }
    Some(CloneTarget {
        url: format!("https://github.com/{owner}/{repo}.git"),
        repo: repo.to_string(),
    })
}

/// A GitHub repository name is a single path segment. Reject `.`/`..` and any
/// separator so it can't be used as a folder name to escape the chosen parent
/// directory when the clone flow joins it (`parent.join(repo)`).
fn is_valid_repo_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', ':'])
        && !name.contains(char::is_whitespace)
}

/// How long a successful Issues or Pull Requests probe read stays fresh
/// enough to skip another background fetch. Both probes share one constant
/// so they cannot drift into two cadences. Recency is in-memory only: a
/// process start is always stale, the same rule as the spawn-time fetch
/// TTL (a restart must not trust a snapshot from a previous run).
#[cfg(test)]
pub const PROBE_FETCH_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshDecision {
    ServeCached,
    /// No fresh success, and no fetch is running. Start one live read.
    FetchNow,
    /// A live read is already running. Do not start a second one.
    JoinInFlight,
}

/// `age` is the time since the last *successful* live read. `None` means
/// this process has not seen a success. A fresh snapshot is served even
/// when some other refresh is in flight — an in-flight call must not hide
/// a read that already succeeded. Once the snapshot is stale, an in-flight
pub fn refresh_decision(
    age: Option<Duration>,
    ttl: Duration,
    refresh_in_flight: bool,
) -> RefreshDecision {
    if matches!(age, Some(age) if age < ttl) {
        return RefreshDecision::ServeCached;
    }
    if refresh_in_flight {
        return RefreshDecision::JoinInFlight;
    }
    RefreshDecision::FetchNow
}

/// What a probe should show after a live attempt and an optional snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeRead<T, E> {
    /// The live fetch succeeded. Show this, not the cache.
    Live(T),
    /// The live fetch failed and a prior snapshot exists (offline).
    Cached(T),
    /// The live fetch failed and there is no snapshot.
    Unavailable(E),
}

/// Merge a live attempt with an optional cached snapshot.
/// A successful live value always wins, including when `cache` is missing
pub fn combine_live_and_cache<T, E>(live: Result<T, E>, cache: Option<T>) -> ProbeRead<T, E> {
    match live {
        Ok(value) => ProbeRead::Live(value),
        Err(err) => match cache {
            Some(cached) => ProbeRead::Cached(cached),
            None => ProbeRead::Unavailable(err),
        },
    }
}

/// True when a GitHub error body is a primary or secondary rate limit.
/// Callers keep the upstream status and body; this only decides whether
/// to log the failure as a rate limit rather than a missing repository.
pub(super) fn is_rate_limit_body(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    lower.contains("rate limit") || lower.contains("secondary rate")
}

#[derive(Debug, serde::Deserialize)]
struct GraphQLRepositoryResponse<R> {
    data: Option<GraphQLRepositoryData<R>>,
    errors: Option<Vec<GraphQLResponseError>>,
}

#[derive(Debug, serde::Deserialize)]
struct GraphQLRepositoryData<R> {
    repository: Option<R>,
}

#[derive(Debug, serde::Deserialize)]
struct GraphQLResponseError {
    #[serde(default)]
    message: String,
}

/// Non-success REST responses stay [`GitHubError::Api`]. A 429, or a body
/// that says the call was rate limited, is logged and still returned as
/// that API error — it is never rewritten into "not found".
pub(super) fn rest_failure(status: reqwest::StatusCode, body: String) -> GitHubError {
    if status == reqwest::StatusCode::UNAUTHORIZED {
        shared_token_cache().invalidate();
    }
    if status.as_u16() == 429 || is_rate_limit_body(&body) {
        tracing::warn!(
            "GitHub rate limit ({}) — not a missing repository: {}",
            status.as_u16(),
            body
        );
    }
    GitHubError::Api(status.as_u16(), body)
}

/// `repository: null` on a GraphQL payload. An `errors` entry is the
/// failure itself (rate limit, SAML, permissions) and keeps the HTTP
/// status. Only an error-free null repository is "no such repo" (404).
pub(super) fn graphql_repository_or_error<T>(
    repository: Option<T>,
    errors: Option<String>,
    http_status: u16,
    owner: &str,
    repo: &str,
) -> Result<(T, Option<String>), GitHubError> {
    match repository {
        Some(value) => Ok((value, errors)),
        None => Err(missing_graphql_repository(errors, http_status, owner, repo)),
    }
}

fn missing_graphql_repository(
    errors: Option<String>,
    http_status: u16,
    owner: &str,
    repo: &str,
) -> GitHubError {
    match errors {
        Some(msg) => {
            if is_rate_limit_body(&msg) {
                tracing::warn!(
                    "GitHub rate limit while reading {}/{} pull requests: {}",
                    owner,
                    repo,
                    msg
                );
            }
            GitHubError::Api(http_status, msg)
        }
        None => GitHubError::Api(404, format!("repository {owner}/{repo} not found")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression for the overnight-freeze bug: a GitHub probe against a
    /// server that accepts the TCP connection but never sends a response (a
    /// half-open connection after laptop sleep / dropped Wi-Fi) must *error
    /// out*, not hang forever. A hung blocking request parks a Tauri tokio
    /// worker permanently; enough of them starve the pool and every async
    /// command (agent keystrokes, other probes) stops responding while the
    /// UI stays alive.
    /// The guard thread + `recv_timeout` turns a *hang* into a test
    /// *failure*: without the client's `.timeout(...)` the `send()` never
    /// returns, `recv_timeout` elapses, and we panic with a clear message
    /// instead of wedging CI.
    #[test]
    fn github_client_request_times_out_when_server_never_responds() {
        use std::io::Read;
        use std::net::TcpListener;
        use std::sync::mpsc;
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");

        // Acceptor: accept the connection and hold it open without ever
        // writing a response, so only the request timeout can end the call.
        thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf);
                thread::sleep(Duration::from_secs(30));
            }
        });

        // Short timeouts keep the test fast; this exercises the same builder
        // wiring `GitHubClient::new` uses.
        let client = build_http_client(Duration::from_secs(5), Duration::from_secs(1))
            .expect("build client");

        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let result = client.get(format!("http://{addr}/")).send();
            let _ = tx.send(result.is_err());
        });

        match rx.recv_timeout(Duration::from_secs(10)) {
            Ok(true) => { /* request timed out and returned Err — correct */ }
            Ok(false) => panic!("request unexpectedly succeeded against a silent server"),
            Err(_) => panic!(
                "client.send() did not return within 10s against a never-responding \
                 server — the HTTP client has no request timeout, so a stalled probe \
                 would park a tokio worker forever (worker-starvation freeze)"
            ),
        }
    }

    #[test]
    fn test_parse_owner_repo_https() {
        let result = parse_owner_repo("https://github.com/alondero/buildmesh.git");
        assert_eq!(
            result,
            Some(("alondero".to_string(), "buildmesh".to_string()))
        );
    }

    #[test]
    fn test_parse_owner_repo_ssh() {
        let result = parse_owner_repo("git@github.com:alondero/buildmesh.git");
        assert_eq!(
            result,
            Some(("alondero".to_string(), "buildmesh".to_string()))
        );
    }

    #[test]
    fn test_parse_owner_repo_no_git_suffix() {
        let result = parse_owner_repo("https://github.com/foo/bar");
        assert_eq!(result, Some(("foo".to_string(), "bar".to_string())));
    }

    #[test]
    fn test_parse_owner_repo_invalid() {
        assert_eq!(parse_owner_repo("https://gitlab.com/foo/bar"), None);
    }

    /// `parse_owner_repo` reads existing `origin` remotes (HTTPS or scp-style
    /// SSH). The clone flow's `ssh://` support lives in its own parser, so this
    /// shared helper's contract stays exactly as its other callers expect.
    #[test]
    fn test_parse_owner_repo_ignores_ssh_url_form() {
        assert_eq!(
            parse_owner_repo("ssh://git@github.com/alondero/buildmesh.git"),
            None
        );
    }

    #[test]
    fn parse_clone_input_https_normalises_to_clone_url() {
        let target = parse_clone_input("https://github.com/alondero/buildmesh").unwrap();
        assert_eq!(target.url, "https://github.com/alondero/buildmesh.git");
        assert_eq!(target.repo, "buildmesh");
    }

    #[test]
    fn parse_clone_input_strips_git_suffix_and_trailing_slash() {
        let target = parse_clone_input("  https://github.com/alondero/buildmesh.git/  ").unwrap();
        assert_eq!(target.url, "https://github.com/alondero/buildmesh.git");
        assert_eq!(target.repo, "buildmesh");
    }

    #[test]
    fn parse_clone_input_normalises_ssh_forms_and_keeps_their_flavour() {
        let scp = parse_clone_input("git@github.com:alondero/buildmesh.git").unwrap();
        assert_eq!(scp.url, "git@github.com:alondero/buildmesh.git");
        assert_eq!(scp.repo, "buildmesh");

        // The `ssh://` flavour the user typed is preserved, but normalised to a
        // canonical `<owner>/<repo>.git` (the input above already carried it).
        let ssh = parse_clone_input("ssh://git@github.com/alondero/buildmesh").unwrap();
        assert_eq!(ssh.url, "ssh://git@github.com/alondero/buildmesh.git");
        assert_eq!(ssh.repo, "buildmesh");
    }

    /// A pasted subpath must be stripped, not forwarded. The SSH path used to
    /// pass the user's string through verbatim, which handed `git clone` a URL
    /// it cannot resolve (`git@github.com:owner/repo/extra`).
    #[test]
    fn parse_clone_input_strips_subpaths_from_every_url_form() {
        let https = parse_clone_input("https://github.com/alondero/buildmesh/tree/main").unwrap();
        assert_eq!(https.url, "https://github.com/alondero/buildmesh.git");
        assert_eq!(https.repo, "buildmesh");

        let scp = parse_clone_input("git@github.com:alondero/buildmesh/extra").unwrap();
        assert_eq!(scp.url, "git@github.com:alondero/buildmesh.git");
        assert_eq!(scp.repo, "buildmesh");

        let ssh = parse_clone_input("ssh://git@github.com/alondero/buildmesh/tree/main").unwrap();
        assert_eq!(ssh.url, "ssh://git@github.com/alondero/buildmesh.git");
        assert_eq!(ssh.repo, "buildmesh");
    }

    #[test]
    fn parse_clone_input_accepts_bare_owner_repo() {
        let target = parse_clone_input("alondero/buildmesh").unwrap();
        assert_eq!(target.url, "https://github.com/alondero/buildmesh.git");
        assert_eq!(target.repo, "buildmesh");
    }

    #[test]
    fn parse_clone_input_rejects_non_github_and_incomplete() {
        assert_eq!(parse_clone_input(""), None);
        assert_eq!(parse_clone_input("   "), None);
        assert_eq!(parse_clone_input("buildmesh"), None);
        assert_eq!(parse_clone_input("https://gitlab.com/foo/bar"), None);
        assert_eq!(parse_clone_input("owner/repo/extra"), None);
        assert_eq!(parse_clone_input("owner /repo"), None);
    }

    /// The repo name becomes the destination folder name, so `.`/`..` (or a
    /// name carrying a separator) must never be accepted — otherwise the clone
    /// could land outside the parent folder the user picked.
    #[test]
    fn parse_clone_input_rejects_path_traversal_repo_names() {
        assert_eq!(parse_clone_input("owner/.."), None);
        assert_eq!(parse_clone_input("owner/."), None);
        assert_eq!(parse_clone_input("https://github.com/owner/.."), None);
    }

    #[test]
    fn test_parse_gh_hosts_yaml() {
        let content = r#"github.com:
    user: testuser
    oauth_token: gho_abc123def456
    git_protocol: ssh
"#;
        assert_eq!(
            parse_gh_hosts_yaml(content),
            Some("gho_abc123def456".to_string())
        );
    }

    #[test]
    fn test_parse_gh_hosts_yaml_quoted() {
        let content = r#""github.com":
    oauth_token: "gho_quoted_token"
"#;
        assert_eq!(
            parse_gh_hosts_yaml(content),
            Some("gho_quoted_token".to_string())
        );
    }

    #[test]
    fn test_parse_gh_hosts_yaml_missing() {
        let content = r#"gitlab.com:
    oauth_token: gho_wrong
"#;
        assert_eq!(parse_gh_hosts_yaml(content), None);
    }

    #[test]
    fn successful_live_fetch_wins_over_a_missing_cache() {
        let read = combine_live_and_cache::<&str, &str>(Ok("live"), None);
        assert_eq!(read, ProbeRead::Live("live"));
    }

    #[test]
    fn successful_live_fetch_wins_over_a_stale_cache() {
        let read: ProbeRead<&str, &str> = combine_live_and_cache(Ok("live"), Some("stale"));
        assert_eq!(
            read,
            ProbeRead::Live("live"),
            "a stale or present cache must not replace a live success"
        );
    }

    #[test]
    fn failed_live_fetch_falls_back_to_cache_when_offline() {
        let read = combine_live_and_cache(Err("offline"), Some("cached"));
        assert_eq!(read, ProbeRead::Cached("cached"));
    }

    #[test]
    fn failed_live_fetch_without_cache_stays_unavailable() {
        let read = combine_live_and_cache::<&str, &str>(Err("offline"), None);
        assert_eq!(read, ProbeRead::Unavailable("offline"));
    }

    #[test]
    fn rate_limit_graphql_error_is_not_rewritten_as_not_found() {
        let err = graphql_repository_or_error(
            None::<()>,
            Some("API rate limit exceeded for user ID 123.".to_string()),
            200,
            "acme",
            "demo",
        )
        .expect_err("rate limit must fail the read");
        match err {
            GitHubError::Api(status, msg) => {
                assert_ne!(status, 404, "rate-limit error must not become 404");
                assert!(msg.contains("rate limit"), "got: {msg}");
            }
            other => panic!("expected Api error, got {other:?}"),
        }
    }

    #[test]
    fn missing_repository_without_graphql_errors_is_404() {
        let err = graphql_repository_or_error(None::<()>, None, 200, "acme", "demo")
            .expect_err("missing repo must fail");
        match err {
            GitHubError::Api(404, msg) => assert!(msg.contains("acme/demo"), "got: {msg}"),
            other => panic!("expected Api(404), got {other:?}"),
        }
    }

    #[test]
    fn rest_rate_limit_preserves_status_and_body() {
        let err = rest_failure(
            reqwest::StatusCode::FORBIDDEN,
            "API rate limit exceeded".to_string(),
        );
        match err {
            GitHubError::Api(403, msg) => assert!(msg.contains("rate limit")),
            other => panic!("expected Api(403), got {other:?}"),
        }
    }
}

#[cfg(test)]
#[path = "sync_token_cache_tests.rs"]
mod token_cache_tests;

#[cfg(test)]
#[path = "sync_policy_tests.rs"]
mod policy_tests;
