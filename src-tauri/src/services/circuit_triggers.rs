//! Trigger ingestion for Autopilot Circuits (spec #1205 / milestone 3,
//! issue #1208): the two passes that START runs without a human —
//!
//! - **GitHub poll pass** (~[`GITHUB_POLL_INTERVAL`], on-demand capable):
//!   walks every enabled circuit whose blueprint declares a
//!   `GithubIssueLabel`/`GithubPullRequestLabel` trigger root, queries the
//!   labelled open issues/PRs on the circuit's mesh repo, and mints a
//!   pending run per unseen source. Deduplication lives in the schema
//!   (`UNIQUE (circuit_id, trigger_identity)` + `INSERT OR IGNORE`), so
//!   the identity string fully decides retrigger behaviour: different
//!   circuits process the same issue independently, and an
//!   already-processed `(circuit, source)` pair never fires twice.
//! - **Interval pass** (every fast tick): fires an Interval-triggered
//!   circuit when its configured cooldown has elapsed since its newest
//!   run. The newest-run timestamp is the anchor, so restarts cannot
//!   shortcut the cooldown. The pass keeps each parsed graph keyed by
//!   its `graph_json` and the earliest next-fire instant. A tick whose
//!   cooldowns are all still ahead does not list circuits or read
//!   anchors. A wake (mint, enable, disable, graph save) or a process
//!   restart re-reads the anchor.
//!
//! Both passes are thin impure skins over pure decision cores
//! ([`interval_should_fire`], [`parse_sqlite_datetime`], the identity
//! builders) unit-tested below — the established "pure core, thin impure
//! seam" split of `circuit_worker` / `stepper`. Threading note: both run
//! on the circuit worker's dedicated OS thread (blocking reqwest +
//! SQLite are fine there), invoked from its tick loop.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

use crate::circuit::context::{CircuitContext, PrContext};
use crate::circuit::model::{CircuitGraph, CircuitNodeKind};
use crate::circuit::security::{gate_trigger, CircuitTrigger, GateDecision};
use crate::db;
use crate::models::AutopilotCircuit;
use crate::services::claude_cloud::pull_requests as cloud_prs;
use crate::services::devin_cloud;
use crate::services::github::GitHubClient;

/// GitHub poll cadence (issue #1208: "~120s, on-demand capable").
pub const GITHUB_POLL_INTERVAL: Duration = Duration::from_secs(120);

/// Millis since the UNIX epoch of the last completed GitHub poll pass.
static LAST_GITHUB_POLL_MS: AtomicU64 = AtomicU64::new(0);

/// Set when something asks for an immediate poll (on-demand capability);
/// consumed by the next tick regardless of the cadence timer.
static POLL_REQUESTED: AtomicBool = AtomicBool::new(false);

/// Ask for a GitHub poll on the worker's next tick instead of waiting
/// for [`GITHUB_POLL_INTERVAL`] to elapse.
pub fn request_github_poll() {
    POLL_REQUESTED.store(true, Ordering::SeqCst);
    super::circuit_worker::wake_circuit_worker();
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Called from the circuit worker's fast-tick loop: runs the GitHub poll
/// pass when the cadence timer has expired OR an on-demand request is
/// pending; otherwise a no-op.
pub fn maybe_poll_github() {
    let due = POLL_REQUESTED.swap(false, Ordering::SeqCst);
    if !due {
        let last = LAST_GITHUB_POLL_MS.load(Ordering::SeqCst);
        let now = now_millis();
        let elapsed = now.saturating_sub(last);
        if last != 0 && Duration::from_millis(elapsed) < GITHUB_POLL_INTERVAL {
            return;
        }
    }
    LAST_GITHUB_POLL_MS.store(now_millis(), Ordering::SeqCst);
    run_github_poll_pass();
}

// Pure decision cores.

/// Best-effort parser for SQLite `datetime('now')` output
/// (`YYYY-MM-DD HH:MM:SS`) into a wall-clock anchor. Shared logic with
/// The trigger poller's private copy — kept local so the trigger core
/// has no cross-module test coupling; divergence would surface as a
/// wrong cooldown, caught by the round-trip test below.
pub(crate) fn parse_sqlite_datetime(s: &str) -> Option<SystemTime> {
    let mut parts = s.split(' ');
    let date = parts.next()?;
    let time = parts.next()?;
    let mut date_parts = date.split('-');
    let year: i32 = date_parts.next()?.parse().ok()?;
    let month: u32 = date_parts.next()?.parse().ok()?;
    let day: u32 = date_parts.next()?.parse().ok()?;
    let mut time_parts = time.split(':');
    let hour: u32 = time_parts.next()?.parse().ok()?;
    let minute: u32 = time_parts.next()?.parse().ok()?;
    let second: u32 = time_parts.next()?.parse().ok()?;
    let naive =
        chrono::NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour, minute, second)?;
    Some(SystemTime::from(
        chrono::DateTime::<chrono::Utc>::from_naive_utc_and_offset(naive, chrono::Utc),
    ))
}

/// The interval trigger's cooldown decision (pure): fire when the
/// circuit never fired (`None` anchor) or when `interval_seconds` have
/// elapsed since the last fire. A non-positive interval never fires —
/// the IPC boundary validates, but a hand-edited `graph_json` must not
/// turn into a hot loop. Clock comes from the caller so the decision is
/// deterministic under test.
pub(crate) fn interval_should_fire(
    last_fire_at: Option<SystemTime>,
    interval_seconds: i64,
    now: SystemTime,
) -> bool {
    if interval_seconds <= 0 {
        return false;
    }
    match last_fire_at {
        None => true,
        Some(t) => {
            now.duration_since(t).unwrap_or(Duration::ZERO)
                >= Duration::from_secs(interval_seconds as u64)
        }
    }
}

/// The dedupe identity of one GitHub-triggered source, scoped into the
/// run ledger as `trigger_identity` (the models doc pins this vocabulary:
/// `<issue|pr>:<number>:<label>`). Combined with the schema's
/// `UNIQUE (circuit_id, trigger_identity)` this makes "two circuits may
/// react to the same issue, one circuit never processes it twice"
/// structural rather than guarded.
pub(crate) fn issue_identity(number: i64, label: &str) -> String {
    format!("issue:{}:{}", number, label)
}

pub(crate) fn pr_identity(number: i64, label: &str) -> String {
    format!("pr:{}:{}", number, label)
}

/// Of the freshly-fetched sources, those whose identity is not already
/// in the circuit's stored set — the mint list. Pure so the
/// "already-processed pairs never retrigger" rule is pinned without
/// network or DB.
pub(crate) fn unseen_identities<'a>(
    fetched: &'a [(String, i64)],
    known: &HashSet<String>,
) -> Vec<&'a (String, i64)> {
    fetched
        .iter()
        .filter(|(id, _)| !known.contains(id))
        .collect()
}

// Impure passes.

/// One GitHub poll pass over every enabled circuit. Per-circuit failures
/// are logged and isolated — one bad remote must not starve the others.
fn run_github_poll_pass() {
    let circuits = match db::list_enabled_circuits() {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(
                "circuits: github poll could not list enabled circuits: {}",
                e
            );
            return;
        }
    };
    for circuit in circuits {
        let graph = match cached_poll_graph(&circuit.graph_json) {
            Some(g) => g,
            None => {
                tracing::warn!(
                    "circuits: circuit {} has unreadable graph_json: {}",
                    circuit.id,
                    CircuitGraph::from_json(&circuit.graph_json).unwrap_err()
                );
                continue;
            }
        };
        for node in &graph.nodes {
            match &node.kind {
                CircuitNodeKind::GithubIssueLabel { label } => {
                    ingest_issues(&circuit, label, graph.is_issue_driven_autopilot_review());
                }
                CircuitNodeKind::GithubPullRequestLabel { label } => {
                    ingest_pull_requests(&circuit, label);
                }
                CircuitNodeKind::CloudSessionPullRequest { max_rounds } => {
                    ingest_cloud_pull_requests(&circuit, *max_rounds);
                }
                _ => {}
            }
        }
    }
}

/// Query labelled open issues for the circuit's mesh repo and mint one
/// pending run per unseen source.
fn ingest_issues(circuit: &AutopilotCircuit, label: &str, review_blueprint: bool) {
    let Some((owner, repo, client)) = repo_client_for(circuit) else {
        return;
    };
    let mut issues = match client.list_open_issues_with_label(&owner, &repo, label) {
        Ok(i) => i,
        Err(e) => {
            tracing::warn!(
                "circuits: issue-label poll for {} on {}/{} failed: {}",
                circuit.name,
                owner,
                repo,
                e
            );
            return;
        }
    };

    // Preserve the issue-trigger dependency ordering: a labelled
    // issue whose `Blocked by` references an open or already-managed issue
    // remains parked, so it cannot consume a circuit run before its
    // prerequisite is resolved. The review blueprint adds this filter here
    // because its Circuit ledger, rather than the retired legacy ledger,
    // owns deduplication.
    if review_blueprint {
        let known_issue_numbers = match db::list_circuit_trigger_identities(circuit.id) {
            Ok(identities) => identities
                .iter()
                .filter_map(|identity| issue_number_from_identity(identity))
                .collect::<Vec<_>>(),
            Err(e) => {
                tracing::warn!(
                    "circuits: could not read known issue identities for {}: {}",
                    circuit.name,
                    e
                );
                return;
            }
        };
        let open_issue_numbers: HashSet<i64> = issues.iter().map(|issue| issue.number).collect();
        issues.retain(|issue| {
            match crate::circuit::issue_dependencies::unresolved_blockers(
                issue,
                &open_issue_numbers,
                &known_issue_numbers,
            ) {
                None => true,
                Some(blockers) => {
                    {
                        tracing::info!(
                            "circuits: issue #{} on circuit {} blocked by {:?} — parked, retry next pass",
                            issue.number,
                            circuit.id,
                            blockers
                        );
                    }
                    false
                }
            }
        });
    }

    // The legacy issue-driven path checks collaborator push access before it
    // launches an agent. The review blueprint keeps the same trust boundary,
    // but records RequireApproval as a circuit gate so the user can approve
    // it from the existing run ledger instead of silently discarding it.
    let mut gate_decisions = HashMap::new();
    if review_blueprint {
        issues.retain(|issue| {
            let trigger = CircuitTrigger::from_issue(&owner, &repo, issue);
            match gate_trigger(&client, &trigger) {
                Ok(decision) => {
                    gate_decisions.insert(issue.number, decision);
                    true
                }
                Err(e) => {
                    // A permission lookup failure is transient. Fail closed
                    // and retry on the next poll rather than auto-running an
                    // issue whose author we could not verify.
                    tracing::warn!(
                        "circuits: permission check for issue #{} on circuit {} failed: {}",
                        issue.number,
                        circuit.id,
                        e
                    );
                    false
                }
            }
        });
    }
    let fetched: Vec<(String, i64)> = issues
        .iter()
        .map(|i| (issue_identity(i.number, label), i.number))
        .collect();
    mint_unseen_runs(circuit, &fetched, |number| {
        issues.iter().find(|i| i.number == number).map(|i| {
            let mut ctx = base_context(circuit);
            ctx.with_issue(
                i.number,
                &i.title,
                &i.body,
                &i.author,
                &i.html_url,
                &i.labels,
            );
            if let Some(decision) = gate_decisions.get(&i.number) {
                ctx.with_collaborator_gate(matches!(decision, GateDecision::AutoRun));
            }
            ctx.with_circuit_finish_prompt(Some(i.number), Some("draft_pr"));
            ctx
        })
    });
}

/// Extract the source issue number from a circuit's stable `issue:<n>:label`
/// identity. Manual, interval, and PR identities intentionally return None.
fn issue_number_from_identity(identity: &str) -> Option<i64> {
    let mut parts = identity.splitn(3, ':');
    if parts.next()? != "issue" {
        return None;
    }
    parts.next()?.parse().ok()
}

/// Query labelled open PRs for the circuit's mesh repo and mint one
/// pending run per unseen source.
fn ingest_pull_requests(circuit: &AutopilotCircuit, label: &str) {
    let Some((owner, repo, client)) = repo_client_for(circuit) else {
        return;
    };
    let prs = match client.list_open_pull_requests_with_label(&owner, &repo, label) {
        Ok(p) => p,
        Err(e) => {
            tracing::warn!(
                "circuits: pr-label poll for {} on {}/{} failed: {}",
                circuit.name,
                owner,
                repo,
                e
            );
            return;
        }
    };
    let fetched: Vec<(String, i64)> = prs
        .iter()
        .map(|p| (pr_identity(p.number, label), p.number))
        .collect();
    mint_unseen_runs(circuit, &fetched, |number| {
        prs.iter().find(|p| p.number == number).map(|p| {
            let mut ctx = base_context(circuit);
            ctx.with_pr(PrContext {
                number: p.number,
                title: &p.title,
                body: &p.body,
                author: &p.author,
                url: &p.html_url,
                head_ref: &p.head_ref,
                labels: &[],
            });
            ctx
        })
    });
}

fn ingest_cloud_pull_requests(circuit: &AutopilotCircuit, max_rounds: i32) {
    let Some((owner, repo, client)) = repo_client_for(circuit) else {
        return;
    };
    if let Err(error) = mint_cloud_runs(
        circuit,
        max_rounds,
        &owner,
        &repo,
        &client,
        cloud_prs::head_is_settled,
    ) {
        tracing::warn!(
            "circuits: cloud session PR poll for {} on {owner}/{repo} failed: {error}",
            circuit.name
        );
    }
}

pub(crate) fn mint_cloud_runs(
    circuit: &AutopilotCircuit,
    max_rounds: i32,
    owner: &str,
    repo: &str,
    client: &GitHubClient,
    settled: impl Fn(i64, i64, &str) -> bool,
) -> Result<(), String> {
    let nodes = db::list_agent_nodes_by_mesh(circuit.mesh_id).map_err(|e| e.to_string())?;
    let sessions = cloud_prs::MeshSessions::from_nodes(&nodes);
    let earlier: Vec<cloud_prs::EarlierRun> = db::circuit::list_circuit_run_identities(circuit.id)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|(id, identity, state)| cloud_prs::EarlierRun {
            id,
            identity,
            finished: db::circuit::is_terminal_run_state(&state),
        })
        .collect();
    let mut started = false;
    for pr in client
        .list_open_pull_requests(owner, repo)
        .map_err(|e| e.to_string())?
    {
        let Some(next) = cloud_prs::next_round(pr.number, &pr.head_sha, max_rounds, &earlier)
        else {
            continue;
        };
        let context = cloud_run_context(
            circuit, max_rounds, owner, repo, client, &pr, &sessions, next, &settled,
        );
        match context {
            Ok(Some(context)) => {
                let identity = cloud_prs::identity(pr.number, &pr.head_sha);
                let run_id = db::create_circuit_run(
                    circuit.id,
                    circuit.mesh_id,
                    &identity,
                    &context.to_json()?,
                )
                .map_err(|e| e.to_string())?;
                started = true;
                tracing::info!(
                    "circuits: circuit {} triggered by {identity} → run {run_id}",
                    circuit.id
                );
            }
            Ok(None) => {}
            Err(error) => tracing::warn!(
                "circuits: cloud session PR #{} on {owner}/{repo} was skipped this pass: {error}",
                pr.number
            ),
        }
    }
    if started {
        super::circuit_worker::wake_circuit_worker_durable();
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn cloud_run_context(
    circuit: &AutopilotCircuit,
    max_rounds: i32,
    owner: &str,
    repo: &str,
    client: &GitHubClient,
    pr: &crate::services::github::PullRequest,
    sessions: &cloud_prs::MeshSessions,
    next: cloud_prs::NextRound,
    settled: impl Fn(i64, i64, &str) -> bool,
) -> Result<Option<CircuitContext>, String> {
    let previous = match next.previous_run {
        Some(run_id) => db::circuit::circuit_run_context(run_id).map_err(|e| e.to_string())?,
        None => None,
    };
    let reviewed = previous
        .as_ref()
        .and_then(|context| context.get("pr.head_sha"));
    if reviewed.is_some_and(|sha| sha.eq_ignore_ascii_case(&pr.head_sha)) {
        return Ok(None);
    }
    let devin = devin_cloud::recognize(pr, owner, repo, sessions);
    let claude_session = match devin {
        Some(_) => None,
        None => cloud_prs::session_for_pr(client, owner, repo, pr, sessions)
            .map_err(|e| e.to_string())?,
    };
    if devin.is_none() && claude_session.is_none() {
        return Ok(None);
    }
    if !settled(circuit.id, pr.number, &pr.head_sha) {
        return Ok(None);
    }
    let decision = if devin.as_ref().is_some_and(|found| found.opened_by_app) {
        GateDecision::AutoRun
    } else {
        gate_trigger(client, &CircuitTrigger::from_pull_request(owner, repo, pr))
            .map_err(|e| e.to_string())?
    };
    let mut ctx = base_context(circuit);
    ctx.with_pr(PrContext {
        number: pr.number,
        title: &pr.title,
        body: &pr.body,
        author: &pr.author,
        url: &pr.html_url,
        head_ref: &pr.head_ref,
        labels: &[],
    });
    ctx.with_collaborator_gate(matches!(decision, GateDecision::AutoRun));
    ctx.set("pr.head_sha", pr.head_sha.as_str());
    let (provider, session_id, session_url): (_, _, fn(&str) -> String) = match devin {
        Some(found) => (
            devin_cloud::PROVIDER_ID,
            found.session_id,
            devin_cloud::session_url,
        ),
        None => (
            super::claude_cloud::PROVIDER_ID,
            claude_session,
            super::claude_cloud::session_url,
        ),
    };
    ctx.set("cloud.provider", provider);
    if let Some(session_id) = session_id {
        ctx.set("cloud.session_url", session_url(&session_id));
        ctx.set("cloud.session_id", session_id);
    }
    ctx.set("cloud.round", next.round.to_string());
    ctx.set("cloud.max_rounds", max_rounds.to_string());
    if let Some(report) = previous
        .as_ref()
        .and_then(|context| context.get("review.previous_report"))
    {
        ctx.set("review.previous_report", report);
    }
    Ok(Some(ctx))
}

/// Resolve the circuit's mesh origin to `(owner, repo, client)`, or log
/// and return `None` (no origin / non-GitHub origin / no token).
fn repo_client_for(circuit: &AutopilotCircuit) -> Option<(String, String, GitHubClient)> {
    let mesh = match db::get_mesh_by_id(circuit.mesh_id) {
        Ok(m) => m,
        Err(e) => {
            tracing::warn!("circuits: circuit {} mesh lookup failed: {}", circuit.id, e);
            return None;
        }
    };
    let (owner, repo) = match crate::services::github::repository::resolve_github_owner_repo(&mesh)
    {
        Ok(pair) => pair,
        Err(e) => {
            tracing::warn!(
                "circuits: circuit {} ({}) has no GitHub repo: {}",
                circuit.id,
                circuit.name,
                e
            );
            return None;
        }
    };
    match GitHubClient::new() {
        Ok(client) => Some((owner, repo, client)),
        Err(e) => {
            tracing::warn!("circuits: GitHub client unavailable: {}", e);
            None
        }
    }
}

fn base_context(circuit: &AutopilotCircuit) -> CircuitContext {
    let mut ctx = CircuitContext::new();
    ctx.with_circuit(circuit.id, &circuit.name, circuit.mesh_id);
    let mesh_reviewer = db::get_mesh_by_id(circuit.mesh_id)
        .ok()
        .and_then(|mesh| mesh.reviewer_provider);
    ctx.set(
        "review.provider",
        crate::preferences::resolve_reviewer_provider(
            None,
            mesh_reviewer,
            crate::preferences::reviewer_provider(),
        )
        .unwrap_or_default(),
    );
    let action = "draft_pr".to_string();
    ctx.with_circuit_finish_prompt(None, Some(action.as_str()));
    ctx
}

/// Mint pending runs for every fetched source not already in the
/// circuit's ledger, seeding each run's context from its source. The
/// schema's UNIQUE constraint is the final backstop — this pre-filter
/// just avoids rewriting identical rows every pass.
fn mint_unseen_runs(
    circuit: &AutopilotCircuit,
    fetched: &[(String, i64)],
    context_for: impl Fn(i64) -> Option<CircuitContext>,
) {
    let known: HashSet<String> = match db::list_circuit_trigger_identities(circuit.id) {
        Ok(k) => k.into_iter().collect(),
        Err(e) => {
            tracing::warn!(
                "circuits: identity listing failed for {}: {}",
                circuit.id,
                e
            );
            return;
        }
    };
    for (identity, number) in unseen_identities(fetched, &known) {
        let Some(context) = context_for(*number) else {
            continue;
        };
        match db::create_circuit_run(
            circuit.id,
            circuit.mesh_id,
            identity,
            &context.to_json().unwrap_or_else(|_| "{}".to_string()),
        ) {
            Ok(run_id) => {
                tracing::info!(
                    "circuits: circuit {} ({}) triggered by {} → run {}",
                    circuit.id,
                    circuit.name,
                    identity,
                    run_id
                );
            }
            Err(e) => {
                tracing::warn!("circuits: run creation for {} failed: {}", identity, e);
            }
        }
    }
    if !fetched.is_empty() {
        // Fresh runs start within milliseconds instead of waiting out the
        // fast tick. A minted run is a durable change the next pass must
        // act on, so it is never downgraded to self-work.
        super::circuit_worker::wake_circuit_worker_durable();
    }
}

/// Parsed graphs and the earliest next fire for this worker thread.
///
/// The schedule is thread-local so parallel tests, each with their own
/// database, do not share a cooldown. A failed list leaves it untouched:
/// dropping a warm schedule on a busy reader pool would forget cooldowns
/// the next tick still needs, and marking it loaded would hide the retry.
#[derive(Default)]
struct IntervalSchedule {
    loaded: bool,
    refresh: bool,
    earliest: Option<SystemTime>,
    graphs: HashMap<String, CircuitGraph>,
}

thread_local! {
    static INTERVAL_SCHEDULE: RefCell<IntervalSchedule> =
        RefCell::new(IntervalSchedule::default());
}

/// The worker calls this once per loop. A condvar wake (`woke`) invalidates
/// the schedule so the following pass re-reads anchors; a timeout tick does
/// not. Tests call it on their own thread to model that loop.
pub(crate) fn note_interval_wake(woke: bool) {
    if !woke {
        return;
    }
    INTERVAL_SCHEDULE.with(|slot| slot.borrow_mut().refresh = true);
}

/// Drop the in-memory schedule so the next pass reads from the database.
///
/// A process restart already starts cold. Tests call this when an isolated
/// database guard drops, so a recycled libtest thread does not keep the
/// previous test's cooldowns.
#[cfg(test)]
// allow-test-in-production: isolated-db teardown and the interval suite clear
// this thread's schedule; a process restart starts cold without calling it.
pub(crate) fn clear_interval_schedule() {
    INTERVAL_SCHEDULE.with(|slot| *slot.borrow_mut() = IntervalSchedule::default());
}

fn interval_schedule_is_idle(now: SystemTime) -> bool {
    INTERVAL_SCHEDULE.with(|slot| {
        let schedule = slot.borrow();
        if !schedule.loaded || schedule.refresh {
            return false;
        }
        match schedule.earliest {
            Some(due) => now < due,
            None => true,
        }
    })
}

/// One interval pass (fast-tick cadence): fire every enabled
/// Interval-triggered circuit whose cooldown has elapsed.
pub fn run_interval_pass() {
    run_interval_pass_at(SystemTime::now());
}

fn run_interval_pass_at(now: SystemTime) {
    if interval_schedule_is_idle(now) {
        return;
    }
    let circuits = match db::list_enabled_circuits() {
        Ok(circuits) => circuits,
        Err(e) => {
            tracing::warn!(
                "circuits: interval pass could not list enabled circuits: {}",
                e
            );
            return;
        }
    };
    // Take the schedule only after the list succeeds. A panic while deciding
    // leaves the default (cold) schedule, so the next tick reads again.
    let mut schedule = INTERVAL_SCHEDULE.with(|slot| std::mem::take(&mut *slot.borrow_mut()));
    schedule.refresh = false;
    schedule.loaded = true;
    let mut present = HashSet::new();
    let mut earliest: Option<SystemTime> = None;
    for circuit in &circuits {
        present.insert(circuit.graph_json.clone());
        let Some(graph) = cached_interval_graph(&mut schedule, &circuit.graph_json) else {
            continue;
        };
        let Some(interval_seconds) = interval_seconds_of(&graph) else {
            continue;
        };
        if let Some(due) = interval_due(circuit, interval_seconds, now) {
            earliest = Some(match earliest {
                Some(current) => current.min(due),
                None => due,
            });
        }
    }
    schedule.graphs.retain(|json, _| present.contains(json));
    schedule.earliest = earliest;
    INTERVAL_SCHEDULE.with(|slot| *slot.borrow_mut() = schedule);
}

fn cached_poll_graph(json: &str) -> Option<CircuitGraph> {
    INTERVAL_SCHEDULE.with(|slot| cached_interval_graph(&mut slot.borrow_mut(), json))
}

fn cached_interval_graph(schedule: &mut IntervalSchedule, json: &str) -> Option<CircuitGraph> {
    if let Some(graph) = schedule.graphs.get(json) {
        return Some(graph.clone());
    }
    let graph = CircuitGraph::from_json(json).ok()?;
    schedule.graphs.insert(json.to_string(), graph.clone());
    Some(graph)
}

fn interval_seconds_of(graph: &CircuitGraph) -> Option<i64> {
    graph.nodes.iter().find_map(|node| match &node.kind {
        CircuitNodeKind::Interval { interval_seconds } => Some(*interval_seconds),
        _ => None,
    })
}

/// When this circuit next becomes due, if it has a schedule at all.
///
/// `UNIX_EPOCH` means "still due": the anchor read or the mint failed, so
/// the next tick must try again and must not treat the failure as a fire.
/// A non-positive interval, an unreadable graph, and a cooldown that cannot
/// be represented are omitted. Omitting them is not the same as epoch:
/// epoch would make every later tick hit the database.
fn interval_due(
    circuit: &AutopilotCircuit,
    interval_seconds: i64,
    now: SystemTime,
) -> Option<SystemTime> {
    if interval_seconds <= 0 {
        return None;
    }
    // A failed lookup is *unknown*, not "never fired" (issue #1533):
    // `interval_should_fire(None, …)` means "this circuit has never run",
    // so a busy reader pool would mint a new interval run with a fresh
    // timestamp identity — a second run for a circuit that already has
    // one. Skip this circuit's decision instead: the next pass retries.
    let last = match db::latest_circuit_run_created_at(circuit.id) {
        Ok(last) => last,
        Err(e) => {
            tracing::warn!(
                "circuits: circuit {} latest-run lookup failed, skipping this interval pass: {}",
                circuit.id,
                e
            );
            return Some(SystemTime::UNIX_EPOCH);
        }
    };
    let last_anchor = last.as_deref().and_then(parse_sqlite_datetime);
    if !interval_should_fire(last_anchor, interval_seconds, now) {
        return last_anchor.and_then(|anchor| checked_interval_end(anchor, interval_seconds));
    }
    if mint_interval_run(circuit, interval_seconds) {
        checked_interval_end(now, interval_seconds)
    } else {
        Some(SystemTime::UNIX_EPOCH)
    }
}

fn checked_interval_end(anchor: SystemTime, interval_seconds: i64) -> Option<SystemTime> {
    let seconds = u64::try_from(interval_seconds).ok()?;
    anchor.checked_add(Duration::from_secs(seconds))
}

fn mint_interval_run(circuit: &AutopilotCircuit, interval_seconds: i64) -> bool {
    let identity = format!("interval:{}", now_millis());
    let context = base_context(circuit);
    match db::create_circuit_run(
        circuit.id,
        circuit.mesh_id,
        &identity,
        &context.to_json().unwrap_or_else(|_| "{}".to_string()),
    ) {
        Ok(run_id) => {
            tracing::info!(
                "circuits: circuit {} ({}) interval fired ({}s cadence) → run {}",
                circuit.id,
                circuit.name,
                interval_seconds,
                run_id
            );
            super::circuit_worker::wake_circuit_worker_durable();
            true
        }
        Err(e) => {
            tracing::warn!("circuits: interval run creation failed: {}", e);
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn epoch_plus(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(secs)
    }

    // -- interval_should_fire -------------------------------------------------

    #[test]
    fn interval_fires_immediately_when_the_circuit_never_fired() {
        assert!(interval_should_fire(None, 300, epoch_plus(0)));
    }

    #[test]
    fn interval_respects_the_cooldown_window() {
        // Fired at t=1000, interval 300: not at t=1299, yes at t=1300.
        let last = epoch_plus(1_000);
        assert!(!interval_should_fire(Some(last), 300, epoch_plus(1_299)));
        assert!(interval_should_fire(Some(last), 300, epoch_plus(1_300)));
    }

    #[test]
    fn interval_never_fires_on_a_non_positive_interval() {
        // Hand-edited graph_json guard: no hot loops.
        assert!(!interval_should_fire(None, 0, epoch_plus(9_999)));
        assert!(!interval_should_fire(None, -5, epoch_plus(9_999)));
    }

    #[test]
    fn interval_treats_a_clock_rolled_back_anchor_as_not_yet_elapsed() {
        // A future anchor (clock rolled back after firing) must not
        // hot-loop: duration_since saturates to zero < interval, so the
        // trigger waits out the window again. Conservative by design.
        let future = epoch_plus(9_999);
        assert!(!interval_should_fire(Some(future), 60, epoch_plus(1_000)));
    }

    // -- sqlite datetime parsing ----------------------------------------------

    #[test]
    fn parses_sqlite_datetime_output() {
        // "1970-01-02 12:34:56" must land exactly 45,296 seconds after
        // the epoch — pinned so any SQLite format change surfaces here
        // rather than as silently-shortened cooldowns.
        let parsed = parse_sqlite_datetime("1970-01-02 12:34:56").expect("parses");
        let expected =
            SystemTime::UNIX_EPOCH + Duration::from_secs(86_400 + 12 * 3_600 + 34 * 60 + 56);
        assert_eq!(parsed, expected);
    }

    #[test]
    fn garbage_datetimes_degrade_to_none_not_panic() {
        assert!(parse_sqlite_datetime("").is_none());
        assert!(parse_sqlite_datetime("not a date").is_none());
        assert!(parse_sqlite_datetime("2026-13-99 99:99:99").is_none());
    }

    // -- identity builders + unseen filter --------------------------------------

    #[test]
    fn identities_match_the_models_doc_vocabulary() {
        assert_eq!(
            issue_identity(42, "buildmesh:run"),
            "issue:42:buildmesh:run"
        );
        assert_eq!(pr_identity(7, "review-me"), "pr:7:review-me");
    }

    #[test]
    fn unseen_filter_keeps_only_sources_without_a_stored_identity() {
        let fetched = vec![
            (issue_identity(1, "go"), 1),
            (issue_identity(2, "go"), 2),
            (pr_identity(3, "go"), 3),
        ];
        let known: HashSet<String> = [issue_identity(2, "go")].into_iter().collect();
        let planned = unseen_identities(&fetched, &known);
        assert_eq!(planned.len(), 2);
        assert_eq!(planned[0].1, 1, "unseen issue stays");
        assert_eq!(planned[1].1, 3, "PRs dedupe independently of issues");
    }

    #[test]
    fn the_same_source_is_seen_again_only_through_its_own_circuit() {
        // The dedupe set is per-circuit (the caller passes that circuit's
        // identities only), so the same issue identity appearing in two
        // passes for DIFFERENT circuits is filtered by neither — pinned
        // here by showing the filter itself is scoped to what it's given.
        let fetched = vec![(issue_identity(42, "buildmesh:run"), 42)];
        let other_circuits_known: HashSet<String> = HashSet::new();
        assert_eq!(unseen_identities(&fetched, &other_circuits_known).len(), 1);
    }
}

#[cfg(test)]
#[path = "circuit_triggers_interval_tests.rs"]
mod interval_tests;

#[cfg(test)]
#[path = "circuit_triggers_cloud_tests.rs"]
mod cloud_tests;
