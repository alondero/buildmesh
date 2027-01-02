//! Canonical mobile-route wire fixtures (issue #2318).
//!
//! The Android client reads untyped JSON, so its tests used to mock the
//! desktop with bodies written by hand. When the desktop changed a response
//! shape, those hand-written bodies kept passing: the issues feed moving to
//! `{items, completeness}` (issue #2024) and the mesh-scoped Create PR and
//! saved Launch Configuration launches all broke while the Android tests
//! stayed green (issue #2318). The web client is protected because it imports
//! the ts-rs generated types; the phone had no equivalent.
//!
//! This module is the other half of that fix. It builds one canonical sample
//! of each mobile-route body the phone reads and sends **from the Rust wire
//! type the route actually sends**, and pins the result as a committed JSON
//! fixture that the Android
//! JVM tests and the instrumentation dispatcher read instead of inline
//! strings. A Rust wire change therefore fails a test on both sides: the
//! fixture gate below reports the drift, and — once the fixture is
//! regenerated — the Android test reads the new shape and fails against the
//! client that has not caught up.
//!
//! The fixtures live in `android/app/src/test/resources/mobile-wire/`, next
//! to the tests that read them. The gate compares them, so a stale committed
//! fixture fails the Rust suite rather than being silently rewritten, and
//! `the_fixture_directory_holds_only_derived_fixtures` fails when the
//! directory holds a file no Rust type produces, so a fixture left behind by a
//! rename fails the suite too.
//!
//! Regenerating after an intentional wire change:
//!
//! ```text
//! cd src-tauri && cargo test --lib http::mobile_wire -- --ignored
//! ```

use serde::Serialize;

/// The committed fixture directory, relative to the crate root.
const FIXTURE_DIR: &str = "../android/app/src/test/resources/mobile-wire";

/// One mobile-route body and the fixture file that carries it.
struct Fixture {
    /// The fixture file name, without the `.json` suffix.
    name: &'static str,
    /// The body, serialised from the wire type the route sends.
    body: serde_json::Value,
}

/// Serialise `value` the way the route does and keep it as a fixture.
fn fixture<T: Serialize>(name: &'static str, value: &T) -> Fixture {
    Fixture {
        name,
        body: serde_json::to_value(value).expect("mobile wire fixture serialises"),
    }
}

/// Serialise a request body the way the phone sends it.
///
/// A request struct carries the fields the route *accepts*, including the
/// ones it defaults. The phone omits the ones it has nothing to say about,
/// so the canonical body drops the `None` fields and the keys the route
/// defaults — the body on the wire, not the body in memory.
fn request_fixture<T: Serialize>(name: &'static str, value: &T, defaulted: &[&str]) -> Fixture {
    let mut body = serde_json::to_value(value).expect("mobile wire request fixture serialises");
    if let Some(object) = body.as_object_mut() {
        for key in defaulted {
            object.remove(*key);
        }
        object.retain(|_, value| !value.is_null());
    }
    Fixture { name, body }
}

// ----- the canonical samples -------------------------------------------

/// The mesh the phone lists: one row, with the fields the client reads.
fn mesh() -> crate::models::Mesh {
    crate::models::Mesh {
        id: 3,
        name: "QA mesh".to_string(),
        path: "/repo".to_string(),
        base_ref: "main".to_string(),
        ..Default::default()
    }
}

/// The agent node the phone lists, and the node the issue and PR spawn
/// routes answer with.
fn agent_node() -> crate::models::AgentNode {
    crate::models::AgentNode {
        id: 17,
        mesh_id: 3,
        name: "Created agent".to_string(),
        path: "/repo".to_string(),
        branch: "main".to_string(),
        env: crate::models::EnvType::Windows,
        provider: "claude".to_string(),
        status: crate::models::SessionStatus::Idle,
        ..Default::default()
    }
}

/// The capability descriptor every Spawn Menu row carries. The phone reads
/// `accepts_initial_prompt` to decide whether a row can take a backend-built
/// prompt.
fn harness_capabilities(
    harness_id: &str,
    plain_terminal: bool,
    supports_prefill: bool,
) -> crate::agent::capabilities::HarnessCapabilities {
    crate::agent::capabilities::HarnessCapabilities {
        harness_id: harness_id.to_string(),
        background_inference: None,
        supports_resume: !plain_terminal,
        auto_resume_on_startup: false,
        requires_attention_hook: false,
        attention_capability: crate::agent::capabilities::AttentionCapability::None,
        supports_passive_turn_watcher: false,
        supports_native_turn_pull: false,
        supports_result_file_handoff: !plain_terminal,
        produces_readable_transcript: true,
        structured_chat: crate::agent::capabilities::StructuredChat::Projected,
        supports_model_override: true,
        supports_model_effort_discovery: false,
        supports_agent: false,
        supports_effort_override: false,
        supports_extra_args: true,
        supports_prefill,
        accepts_initial_prompt: supports_prefill || !plain_terminal,
        requires_initial_prompt: false,
        is_plain_terminal: plain_terminal,
        effort_control: crate::agent::capabilities::EffortControlKind::None,
        permission_modes: Vec::new(),
        default_permission_mode: None,
        available_on: vec!["windows".to_string()],
        display_modes: Vec::new(),
        default_display_mode: None,
    }
}

/// The saved Launch Configuration a menu row carries under `configuration`.
fn saved_configuration() -> crate::preferences::spawn_configurations::SpawnConfiguration {
    crate::preferences::spawn_configurations::SpawnConfiguration {
        id: "launch/405f11ec".to_string(),
        name: "Saved agent".to_string(),
        spawn_option_id: "claude".to_string(),
        harness_id: Some("claude".to_string()),
        ..Default::default()
    }
}

/// One Spawn Menu row. `configuration` marks a saved Launch Configuration;
/// `unavailable_reason` marks a row that cannot launch now.
///
/// A plain terminal is not resumable: the archive dialog only offers rows it
/// can resume, so the flag decides whether the terminal row is offered there.
struct MenuRow {
    /// The row's id: the Spawn Option, or the saved configuration's id.
    id: &'static str,
    /// The row's display label.
    label: &'static str,
    /// The harness behind the row.
    harness_id: &'static str,
    /// The proxied account, when the row is a proxied Spawn Option.
    provider_id: Option<&'static str>,
    /// A plain terminal is not resumable and cannot take a prompt.
    plain_terminal: bool,
    /// Whether the row can take a backend-built prompt.
    supports_prefill: bool,
    /// The saved Launch Configuration the row carries, when it has one.
    configuration: Option<crate::preferences::spawn_configurations::SpawnConfiguration>,
    /// Why the row cannot launch now.
    unavailable_reason: Option<&'static str>,
}

fn provider_row(row: MenuRow) -> crate::agent::provider::ProviderInfo {
    crate::agent::provider::ProviderInfo {
        id: row.id.to_string(),
        label: row.label.to_string(),
        color: "#5b6472".to_string(),
        icon: row.label.chars().next().unwrap_or('?').to_string(),
        resumable: !row.plain_terminal,
        harness_id: row.harness_id.to_string(),
        provider_id: row.provider_id.map(str::to_string),
        brand_id: Some(row.provider_id.map(str::to_string).unwrap_or_else(|| {
            crate::agent::harness_catalog::harness_adapter_id(row.harness_id).to_string()
        })),
        is_proxied: row.provider_id.is_some(),
        group_key: row.harness_id.to_string(),
        capabilities: harness_capabilities(
            row.harness_id,
            row.plain_terminal,
            row.supports_prefill,
        ),
        runtime: None,
        configurations: Vec::new(),
        configuration: row.configuration,
        unavailable_reason: row.unavailable_reason.map(str::to_string),
        verification_warning: None,
        effective_permission: None,
    }
}

/// The Spawn Menu the phone renders, in the backend's own order: a plain
/// terminal, a saved Launch Configuration, a proxied provider, and a row
/// whose executable is missing.
fn provider_menu() -> Vec<crate::http::routes::providers::MobileSpawnOption> {
    let providers = vec![
        provider_row(MenuRow {
            id: "terminal",
            label: "Terminal",
            harness_id: "terminal",
            provider_id: None,
            plain_terminal: true,
            supports_prefill: false,
            configuration: None,
            unavailable_reason: None,
        }),
        provider_row(MenuRow {
            id: "launch/405f11ec",
            label: "Saved agent",
            harness_id: "claude",
            provider_id: None,
            plain_terminal: false,
            supports_prefill: true,
            configuration: Some(saved_configuration()),
            unavailable_reason: None,
        }),
        provider_row(MenuRow {
            id: "claude:minimax",
            label: "MiniMax via Claude Code",
            harness_id: "claude",
            provider_id: Some("minimax"),
            plain_terminal: false,
            supports_prefill: true,
            configuration: None,
            unavailable_reason: None,
        }),
        provider_row(MenuRow {
            id: "codex",
            label: "Unavailable agent",
            harness_id: "codex",
            provider_id: None,
            plain_terminal: false,
            supports_prefill: true,
            configuration: None,
            unavailable_reason: Some("Missing executable"),
        }),
    ];
    crate::http::routes::providers::phone_menu(providers, sample_logins())
}

pub(crate) fn sample_logins() -> Vec<crate::services::harness_logins::HarnessLoginStatus> {
    [
        ("default", "Default", true, false),
        ("work", "Work", false, true),
        ("guest", "Guest", false, false),
    ]
    .into_iter()
    .map(
        |(id, label, is_default, signed_in)| crate::services::harness_logins::HarnessLoginStatus {
            id: id.into(),
            harness_id: "codex".into(),
            label: label.into(),
            home: "C:/private-home".into(),
            is_default,
            signed_in,
            email: Some("private@example.test".into()),
            plan: None,
            same_account_as: None,
            sign_in: None,
        },
    )
    .collect()
}

/// The completeness block every multi-page GitHub read carries.
fn completeness() -> crate::services::github::pagination::GitHubPageCompleteness {
    crate::services::github::pagination::GitHubPageCompleteness {
        returned: 1,
        pages_fetched: 1,
        complete: true,
        incomplete_reason: None,
        reported_total: None,
    }
}

/// The issues feed: the `{items, completeness}` wrapper the desktop moved to
/// in issue #2024.
fn issues_feed() -> crate::services::github::wire::GitHubIssueFeed {
    crate::services::github::wire::GitHubIssueFeed {
        items: vec![crate::services::github::wire::GitHubIssue {
            number: 42,
            title: "Fix deadline".to_string(),
            body: "Issue details".to_string(),
            url: "https://github.com/octo/r/issues/42".to_string(),
            state: "open".to_string(),
            labels: vec!["bug".to_string()],
            blocked_by: vec![43],
            author: "octo".to_string(),
        }],
        completeness: completeness(),
        remote_state: crate::services::github::wire::OpenPrRemoteState::Github,
    }
}

/// The pull request feed: the same `{items, completeness}` wrapper.
fn pulls_feed() -> crate::services::github::wire::GitHubPullRequestFeed {
    crate::services::github::wire::GitHubPullRequestFeed {
        items: vec![crate::services::github::wire::GitHubPullRequest {
            number: 42,
            title: "Fix deadline".to_string(),
            body: String::new(),
            url: "https://github.com/octo/r/pull/42".to_string(),
            state: "open".to_string(),
            draft: false,
            merged_at: None,
            head_ref: "feat/deadline".to_string(),
            head_repo_owner: "octo".to_string(),
            head_repo_clone_url: "https://github.com/octo/r.git".to_string(),
            head_sha: "abc123".to_string(),
            author: "octo".to_string(),
            mergeable: None,
            mergeable_state: "unknown".to_string(),
            checks_state: None,
            review_decision: None,
        }],
        completeness: completeness(),
        remote_state: crate::services::github::wire::OpenPrRemoteState::Github,
        // The mobile route walks every page itself, so the body it sends is
        // the whole list rather than a page plus a cursor.
        next_cursor: None,
    }
}

/// The pull request feed with nothing in it: the mesh has no open pull
/// requests.
fn pulls_feed_empty() -> crate::services::github::wire::GitHubPullRequestFeed {
    crate::services::github::wire::GitHubPullRequestFeed {
        items: Vec::new(),
        completeness: crate::services::github::pagination::GitHubPageCompleteness {
            returned: 0,
            pages_fetched: 0,
            complete: true,
            incomplete_reason: None,
            reported_total: None,
        },
        remote_state: crate::services::github::wire::OpenPrRemoteState::Github,
        next_cursor: None,
    }
}

/// The label catalog the Issues screen offers, with the autopilot triggers
/// that label carries.
fn issue_labels() -> crate::http::routes::issues::IssueLabelCatalog {
    crate::http::routes::issues::IssueLabelCatalog {
        labels: vec!["bug".to_string(), "buildmesh:run".to_string()],
        autopilot_triggers: [("buildmesh:run".to_string(), vec!["Ship fixes".to_string()])]
            .into_iter()
            .collect(),
    }
}

/// The archived sessions the Archive screen offers for resume.
fn archived_agent_nodes() -> Vec<crate::services::agent_node_discovery::ArchivedAgentNode> {
    vec![crate::services::agent_node_discovery::ArchivedAgentNode {
        session_id: "saved-session".to_string(),
        first_message: "Archived work".to_string(),
        branch: Some("topic".to_string()),
        cwd: Some("/repos/buildmesh".to_string()),
        timestamp: Some("2026-01-01T00:00:00Z".to_string()),
        worktree_name: Some("tree".to_string()),
        resumable: true,
        provider: Some("claude".to_string()),
        node_id: None,
    }]
}

/// The diff the phone renders for one changed file.
fn git_diff() -> crate::models::DiffResult {
    crate::models::DiffResult {
        files: vec![crate::models::FileDiff {
            path: "src/lib.rs".to_string(),
            hunks: vec![crate::models::DiffHunk {
                old_start: 10,
                old_lines: 2,
                new_start: 10,
                new_lines: 3,
                old_highlighted: String::new(),
                new_highlighted: String::new(),
                lines: vec![crate::models::DiffLine {
                    line_type: "add".to_string(),
                    content: "    let mesh = Mesh::default();".to_string(),
                    old_num: None,
                    new_num: Some(11),
                    cr: None,
                    no_eol: None,
                }],
                lines_highlighted: Vec::new(),
            }],
            status: "modified".to_string(),
            old_path: None,
            content_id: None,
            additions: 1,
            deletions: 0,
            binary: false,
            symlink: None,
            submodule: None,
            large: false,
            old_bytes: 0,
            new_bytes: 0,
        }],
    }
}

/// The branch the phone shows for an agent node.
fn git_branch() -> crate::http::routes::git::GitBranchResponse {
    crate::http::routes::git::GitBranchResponse {
        branch: "main".to_string(),
    }
}

/// Whether the GitHub CLI is authenticated on the desktop.
fn gh_auth() -> crate::http::routes::git::GitHubAuthStatus {
    crate::http::routes::git::GitHubAuthStatus { ok: true }
}

/// Every fixture the Android client reads, in the order the routes are
/// documented.
/// A running node's glance (the transcript layer present) and a terminal
/// node's (no transcript, with its reason), so the phone reads both shapes.
fn node_glances() -> [crate::services::node_glance::NodeGlance; 2] {
    use crate::services::node_glance::NodeGlance;
    use crate::services::transcript_reader::glance::GlanceActivity;
    use crate::services::transcript_reader::{TranscriptGlance, UnavailableReason};
    let running = NodeGlance {
        node_id: 7,
        status: crate::models::SessionStatus::Running,
        observed_at_ms: 1_793_793_600_000,
        status_since_ms: Some(1_793_792_880_000),
        session_started_at_ms: Some(1_793_786_400_000),
        created_at_ms: 1_793_786_000_000,
        transcript: Some(TranscriptGlance {
            last_prompt: Some("Fix the login redirect".to_string()),
            last_message: Some("The redirect drops the query string; fixing it now.".to_string()),
            message_after_prompt: true,
            activity: vec![
                GlanceActivity {
                    tool: "Edit".to_string(),
                    target: Some("src/auth/redirect.ts".to_string()),
                },
                GlanceActivity {
                    tool: "Bash".to_string(),
                    target: Some("npm test".to_string()),
                },
            ],
            tool_calls_since_prompt: 14,
            updated_at_ms: Some(1_793_793_592_000),
            said: Vec::new(),
        }),
        transcript_unavailable: None,
    };
    let unsupported = NodeGlance {
        node_id: 8,
        status: crate::models::SessionStatus::Ready,
        observed_at_ms: 1_793_793_600_000,
        status_since_ms: Some(1_793_793_300_000),
        session_started_at_ms: None,
        created_at_ms: 1_793_786_000_000,
        transcript: None,
        transcript_unavailable: Some(UnavailableReason::Unsupported),
    };
    [running, unsupported]
}

fn node_uplinks() -> [crate::services::node_uplink::NodeUplink; 2] {
    use crate::agent::capabilities::StructuredChat;
    use crate::services::node_uplink::{NodeUplink, UplinkSync};
    use crate::services::transcript_reader::uplink::{UplinkEntry, UplinkStep, UplinkStepKind};
    use crate::services::transcript_reader::UnavailableReason;
    let working = NodeUplink {
        node_id: 7,
        structured_chat: StructuredChat::Projected,
        status: crate::models::SessionStatus::Running,
        observed_at_ms: 1_793_793_600_000,
        status_since_ms: Some(1_793_792_880_000),
        updated_at_ms: Some(1_793_793_592_000),
        revision: "4f2a".to_string(),
        unchanged: false,
        since: None,
        entries: vec![
            UplinkEntry::Prompt {
                key: "a1".to_string(),
                text: "Fix the login redirect".to_string(),
            },
            UplinkEntry::Work {
                key: "a2".to_string(),
                steps: vec![
                    UplinkStep {
                        tool: "Edit".to_string(),
                        kind: UplinkStepKind::Edit,
                        target: Some("src/auth/redirect.ts".to_string()),
                        diff: Some("-go(path)\n+go(path + query)".to_string()),
                        detail: None,
                    },
                    UplinkStep {
                        tool: "Bash".to_string(),
                        kind: UplinkStepKind::Command,
                        target: Some("npm test".to_string()),
                        diff: None,
                        detail: Some("timeout: 60".to_string()),
                    },
                ],
            },
            UplinkEntry::Reply {
                key: "a3".to_string(),
                text: "The redirect keeps its **query string** now.".to_string(),
            },
        ],
        has_earlier: true,
        unavailable: None,
        sync: UplinkSync::Following,
        read_only: None,
    };
    let none = NodeUplink {
        node_id: 8,
        structured_chat: StructuredChat::None,
        status: crate::models::SessionStatus::Ready,
        observed_at_ms: 1_793_793_600_000,
        status_since_ms: None,
        updated_at_ms: None,
        revision: String::new(),
        unchanged: false,
        since: None,
        entries: Vec::new(),
        has_earlier: false,
        unavailable: Some(UnavailableReason::Unsupported),
        sync: UplinkSync::Following,
        read_only: None,
    };
    [working, none]
}

fn uplink_commands() -> crate::agent::command_catalog::HarnessCommands {
    use crate::agent::command_catalog::{
        HarnessCommand, HarnessCommandKind, HarnessCommandOrigin, HarnessCommands,
    };
    HarnessCommands {
        commands: vec![
            HarnessCommand {
                name: "ship".to_string(),
                insert: "/ship".to_string(),
                description: Some("Ship it".to_string()),
                arguments: Some("<env>".to_string()),
                aliases: vec!["release".to_string()],
                kind: HarnessCommandKind::Skill,
                origin: HarnessCommandOrigin::Project,
            },
            HarnessCommand {
                name: "compact".to_string(),
                insert: "/compact".to_string(),
                description: None,
                arguments: None,
                aliases: Vec::new(),
                kind: HarnessCommandKind::Command,
                origin: HarnessCommandOrigin::BuiltIn,
            },
        ],
        reported: true,
        menu_keys: "/".to_string(),
    }
}

fn room_messages() -> Vec<crate::models::RoomMessage> {
    use crate::models::{
        RoomEvent, RoomMessage, RoomMessageKind, RoomPullRequest, RoomPullRequestState,
    };
    let base = RoomMessage {
        id: String::new(),
        author: "Created agent".to_string(),
        kind: RoomMessageKind::Node,
        text: String::new(),
        at: 0,
        node_id: Some(17),
        recipient: None,
        recipient_node_id: None,
        receipt: None,
        event: None,
        status: None,
        choices: None,
        request_key: None,
        pr: None,
        circuit: None,
        action: None,
    };
    vec![
        RoomMessage {
            id: "status/17/2026-11-01T09:00:00Z/awaiting_input".to_string(),
            text: "Which parser?".to_string(),
            at: 1_793_793_600_000,
            event: Some(RoomEvent::Question),
            status: Some("awaiting_input".to_string()),
            choices: Some(vec![
                "Existing parser".to_string(),
                "New parser".to_string(),
            ]),
            request_key: Some("req-1".to_string()),
            ..base.clone()
        },
        RoomMessage {
            id: "0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9".to_string(),
            author: "You".to_string(),
            kind: RoomMessageKind::User,
            text: "Use the existing parser.".to_string(),
            at: 1_793_793_660_000,
            node_id: None,
            recipient: Some("Created agent".to_string()),
            recipient_node_id: Some(17),
            receipt: Some("Staged; press Enter to submit".to_string()),
            ..base.clone()
        },
        RoomMessage {
            id: "pr/17/42".to_string(),
            text: "Pull request #42 is open: Fix deadline — https://github.com/octo/repo/pull/42"
                .to_string(),
            at: 1_793_793_720_000,
            event: Some(RoomEvent::Pr),
            pr: Some(RoomPullRequest {
                number: 42,
                url: "https://github.com/octo/repo/pull/42".to_string(),
                title: "Fix deadline".to_string(),
                state: RoomPullRequestState::Open,
                draft: Some(false),
            }),
            ..base
        },
    ]
}

fn companion_task() -> crate::companion::CompanionTask {
    crate::companion::CompanionTask {
        id: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0".to_string(),
        revision: 2,
        generation: 1,
        prompt: "Catch me up".to_string(),
        mesh_id: Some(3),
        relay: false,
        status: "confirming".to_string(),
        steps: vec!["Reading the room".to_string()],
        confirmation: Some("Close node Created agent?".to_string()),
        response: None,
        error: None,
        navigation: None,
    }
}

fn relay_message(
    seq: i64,
    category: crate::models::RelayCategory,
    message: crate::models::RoomMessage,
) -> crate::models::RelayMessage {
    crate::models::RelayMessage {
        seq,
        category,
        mesh_id: Some(3),
        source_message_id: None,
        resolved_at: None,
        issue: None,
        message,
    }
}

fn relay_stream() -> crate::models::RelayStreamPage {
    use crate::models::{
        RelayCategory, RelayIssue, RelayMessage, RoomAction, RoomActionField, RoomActionKind,
        RoomActionResult, RoomActionState, RoomCircuitRun, RoomMessage, RoomMessageKind,
    };
    let [question, directive, pull_request]: [RoomMessage; 3] =
        room_messages().try_into().expect("three room messages");
    let node = RoomMessage {
        id: String::new(),
        event: None,
        status: None,
        choices: None,
        request_key: None,
        ..question.clone()
    };
    let row = |id: &str, text: &str, at: i64| RoomMessage {
        id: id.to_string(),
        text: text.to_string(),
        at,
        ..node.clone()
    };
    let assistant = |id: &str, text: &str, at: i64| RoomMessage {
        author: "Companion".to_string(),
        kind: RoomMessageKind::Assistant,
        node_id: None,
        ..row(id, text, at)
    };
    crate::models::RelayStreamPage {
        messages: vec![
            RelayMessage {
                resolved_at: Some(1_793_793_650_000),
                ..relay_message(9, RelayCategory::NeedsYou, question)
            },
            relay_message(3, RelayCategory::Directive, directive),
            relay_message(4, RelayCategory::PrOpened, pull_request),
            RelayMessage {
                issue: Some(RelayIssue {
                    number: 77,
                    url: "https://github.com/octo/repo/issues/77".to_string(),
                    title: "Deadline is off by one".to_string(),
                    state_reason: Some("not_planned".to_string()),
                }),
                ..relay_message(
                    5,
                    RelayCategory::IssueClosed,
                    row("issue-closed/77", "Issue #77 closed", 1_793_793_780_000),
                )
            },
            relay_message(
                6,
                RelayCategory::CircuitOutcome,
                RoomMessage {
                    circuit: Some(RoomCircuitRun {
                        run_id: 8,
                        name: "Review".to_string(),
                        state: "failed".to_string(),
                        subject: Some("Fix deadline".to_string()),
                        last_step: Some("review_pass".to_string()),
                        node_id: Some(17),
                        node_name: Some("Created agent".to_string()),
                        duration_ms: Some(3_900_000),
                    }),
                    ..row("circuit/8/failed", "Review failed", 1_793_793_840_000)
                },
            ),
            relay_message(
                7,
                RelayCategory::Action,
                RoomMessage {
                    action: Some(RoomAction {
                        kind: RoomActionKind::CreateIssue,
                        state: RoomActionState::Partial,
                        task_id: companion_task().id,
                        summary: "Create an issue in Buildmesh".to_string(),
                        fields: vec![RoomActionField {
                            label: "Title".to_string(),
                            value: "Deadline is off by one".to_string(),
                        }],
                        results: vec![RoomActionResult {
                            label: "#78 Deadline is off by one".to_string(),
                            url: Some("https://github.com/octo/repo/issues/78".to_string()),
                            node_id: Some(17),
                            note: Some("Created".to_string()),
                            error: Some("Labels were not applied".to_string()),
                        }],
                        error: Some("One step failed".to_string()),
                    }),
                    ..assistant("action/1", "Create an issue", 1_793_793_900_000)
                },
            ),
            RelayMessage {
                mesh_id: None,
                ..relay_message(
                    8,
                    RelayCategory::Companion,
                    assistant(
                        "companion/1",
                        "[Created agent](buildmesh://node/17) needs you.",
                        1_793_793_960_000,
                    ),
                )
            },
        ],
        latest_seq: 9,
    }
}

fn relay_rollup() -> crate::models::FleetRollup {
    use crate::models::{
        RollupCard, RollupFinish, RollupMesh, RollupSignal, RollupWork, RollupWorkKind,
    };
    crate::models::FleetRollup {
        generated_at: 1_793_794_000_000,
        needs_you: vec![RollupCard {
            key: "node/17".to_string(),
            mesh_id: 3,
            mesh_name: "Buildmesh".to_string(),
            node_id: Some(17),
            node_name: "Created agent".to_string(),
            run_id: None,
            signal: RollupSignal::Question,
            text: "Which parser?".to_string(),
            choices: vec!["Existing parser".to_string(), "New parser".to_string()],
            since_ms: 1_793_793_600_000,
        }],
        stalled: vec![RollupCard {
            key: "run/8".to_string(),
            mesh_id: 3,
            mesh_name: "Buildmesh".to_string(),
            node_id: None,
            node_name: "Review".to_string(),
            run_id: Some(8),
            signal: RollupSignal::ErrorLoop,
            text: "The same step failed three times.".to_string(),
            choices: Vec::new(),
            since_ms: 1_793_793_700_000,
        }],
        working: vec![RollupWork {
            key: "node/18".to_string(),
            kind: RollupWorkKind::Node,
            mesh_id: 3,
            mesh_name: "Buildmesh".to_string(),
            node_id: Some(18),
            run_id: None,
            name: "Second agent".to_string(),
            status: "running".to_string(),
            text: "Running the suite".to_string(),
            since_ms: 1_793_793_800_000,
        }],
        finished: vec![RollupFinish {
            key: "finished/19".to_string(),
            mesh_id: 3,
            mesh_name: "Buildmesh".to_string(),
            node_id: 19,
            name: "Third agent".to_string(),
            status: "ready".to_string(),
            text: "The suite passes.".to_string(),
            message_id: Some("m/3/transcript/19/1793793500000".to_string()),
            since_ms: 1_793_793_500_000,
        }],
        active: Vec::new(),
        idle: vec![RollupMesh {
            mesh_id: 4,
            name: "Website".to_string(),
            nodes: Vec::new(),
            unread: 0,
        }],
        relay_unread: 2,
    }
}

fn saved_prompts() -> Vec<crate::preferences::model::SavedPrompt> {
    vec![
        crate::preferences::model::SavedPrompt {
            id: "prompt-review".to_string(),
            name: "Review changes".to_string(),
            body: "Review the current changes and report issues.".to_string(),
        },
        crate::preferences::model::SavedPrompt {
            id: "prompt-tests".to_string(),
            name: "Add tests".to_string(),
            body: "Add focused regression tests for the current change.".to_string(),
        },
    ]
}

fn fixtures() -> Vec<Fixture> {
    vec![
        // ----- responses -------------------------------------------------
        fixture("meshes", &vec![mesh()]),
        fixture("saved_prompts", &saved_prompts()),
        fixture(
            "nodes",
            &vec![crate::models::AgentNode {
                process_running: Some(false),
                ..agent_node()
            }],
        ),
        fixture("providers", &provider_menu()),
        fixture(
            "harness_model_catalog",
            &crate::agent::model_catalog::HarnessModelCatalog {
                harness_id: "agy".to_string(),
                effort_storage: crate::agent::model_catalog::ModelEffortStorage::EncodedInModel,
                allow_unlisted_models: None,
                models: vec![crate::agent::model_catalog::HarnessCatalogModel {
                    id: "gemini-4-neon-high".to_string(),
                    name: "Gemini 4 Neon".to_string(),
                    description: Some("Exact Antigravity catalog group".to_string()),
                    efforts: ["low", "medium", "high", "xhigh"]
                        .into_iter()
                        .map(|effort| crate::agent::model_catalog::HarnessCatalogEffort {
                            id: effort.to_string(),
                            name: effort.to_string(),
                            description: Some("Effort is encoded in the model id".to_string()),
                            model: Some(format!("gemini-4-neon-{effort}")),
                        })
                        .collect(),
                }],
            },
        ),
        fixture(
            "usage",
            &vec![crate::http::routes::providers::MobileProviderUsage {
                name: "Claude subscription".to_string(),
                meter: crate::services::usage::ProviderMeters {
                    provider: "anthropic".to_string(),
                    usage_tracked: true,
                    usage_page: None,
                    peak_hours: vec![crate::services::usage::peak_hours::deepseek(
                        "Example models",
                    )],
                    cached_at: Some(1_700_000_000),
                    login: None,
                    history: Vec::new(),
                    read_at: None,
                    usage: Some(crate::services::usage::ProviderUsage {
                        provider: "anthropic".to_string(),
                        logged_in: true,
                        windows: vec![crate::services::usage::types::UsageWindow {
                            label: "Weekly".to_string(),
                            used_percent: Some(0.0),
                            resets_at: Some("2026-11-01T12:00:00Z".to_string()),
                        }],
                        balance: Some(crate::services::usage::types::BillingBalance {
                            remaining: 0.0,
                            monthly_spend: Some(12.0),
                            currency: "USD".to_string(),
                        }),
                        meters: vec![crate::services::usage::types::UsageMeter::Unlimited],
                        detail: Some("Pro plan".to_string()),
                        error: None,
                    }),
                },
            }],
        ),
        fixture("agent_node", &agent_node()),
        fixture("node_glance", &node_glances()[0]),
        fixture("node_glance_unsupported", &node_glances()[1]),
        fixture("node_uplink", &node_uplinks()[0]),
        fixture("node_uplink_none", &node_uplinks()[1]),
        fixture("uplink_commands", &uplink_commands()),
        fixture("issues_feed", &issues_feed()),
        fixture("pulls_feed", &pulls_feed()),
        fixture("pulls_feed_empty", &pulls_feed_empty()),
        fixture("issue_labels", &issue_labels()),
        fixture(
            "pr_source",
            &crate::services::github::wire::PrSource {
                head_branch: "topic".to_string(),
                base_branch: "main".to_string(),
            },
        ),
        fixture(
            "pr_mergeability",
            &crate::services::github::wire::PrMergeability {
                mergeable: Some(true),
                mergeable_state: "clean".to_string(),
            },
        ),
        fixture(
            "create_pr_result",
            &crate::services::github::wire::CreatePrResult {
                url: "https://example.invalid/pull/17".to_string(),
                head_branch: "topic".to_string(),
                base_branch: "main".to_string(),
            },
        ),
        fixture(
            "create_node_outcome_active",
            &crate::services::create_operation::CreateNodeOutcome::Active {
                node: agent_node(),
                operation_key: Some("op-1".to_string()),
            },
        ),
        fixture(
            "create_node_outcome_start_pending",
            &crate::services::create_operation::CreateNodeOutcome::StartPending {
                node: agent_node(),
                operation_key: Some("op-1".to_string()),
                reason: "App not ready yet".to_string(),
            },
        ),
        fixture(
            "create_node_outcome_start_failed",
            &crate::services::create_operation::CreateNodeOutcome::StartFailed {
                node: agent_node(),
                operation_key: Some("op-1".to_string()),
                start_error: "claude CLI not found".to_string(),
            },
        ),
        fixture("room_messages", &room_messages()),
        fixture(
            "room_send_outcome",
            &crate::models::RoomSendOutcome {
                failures: vec![crate::models::RoomSendFailure {
                    target: "Created agent".to_string(),
                    node_id: Some(17),
                    message: "Choose an Agent Node to receive the message.".to_string(),
                }],
                companion_task: Some(companion_task()),
            },
        ),
        fixture("companion_task", &companion_task()),
        fixture("relay_stream", &relay_stream()),
        fixture("relay_rollup", &relay_rollup()),
        fixture(
            "relay_unread",
            &crate::models::RelayUnread {
                relay: 2,
                meshes: vec![crate::models::MeshUnread {
                    mesh_id: 3,
                    unread: 1,
                    read_at: 1_793_793_650_000,
                }],
            },
        ),
        fixture(
            "relay_send_outcome",
            &crate::models::RelaySendOutcome {
                failures: vec![crate::models::RoomSendFailure {
                    target: "Buildmesh / Created agent".to_string(),
                    node_id: Some(17),
                    message: "The node has stopped.".to_string(),
                }],
                companion_task: Some(companion_task()),
            },
        ),
        fixture(
            "mesh_github_url",
            &crate::http::routes::git::MeshGitHubUrl {
                url: Some("https://github.com/alondero/buildmesh".to_string()),
            },
        ),
        fixture("archived_agent_nodes", &archived_agent_nodes()),
        fixture("git_diff", &git_diff()),
        fixture("git_branch", &git_branch()),
        fixture("gh_auth", &gh_auth()),
        fixture(
            "ws_ticket",
            &crate::http::ws_ticket::WsTicket {
                ticket: "ticket".to_string(),
            },
        ),
        // ----- requests the phone sends -----------------------------------
        request_fixture(
            "create_node_request_login",
            &crate::http::routes::nodes::CreateNodeRequest {
                mesh_id: 3,
                prompt: Some("Fix it".into()),
                provider: Some("codex".into()),
                configuration_id: None,
                login_id: Some("work".into()),
                rows: Some(24),
                cols: Some(80),
                operation_key: Some("op-1".into()),
            },
            &[],
        ),
        // A saved Launch Configuration travels as `configuration_id` beside
        // its own Spawn Option.
        request_fixture(
            "create_node_request_saved_configuration",
            &crate::http::routes::nodes::CreateNodeRequest {
                mesh_id: 3,
                prompt: Some("Fix it".to_string()),
                provider: Some("claude".to_string()),
                configuration_id: Some("launch/405f11ec".to_string()),
                login_id: None,
                rows: Some(24),
                cols: Some(80),
                operation_key: Some("op-1".to_string()),
            },
            &[],
        ),
        // A proxied Spawn Option has no configuration of its own.
        request_fixture(
            "create_node_request_proxied",
            &crate::http::routes::nodes::CreateNodeRequest {
                mesh_id: 3,
                prompt: None,
                provider: Some("claude:minimax".to_string()),
                configuration_id: None,
                login_id: None,
                rows: Some(24),
                cols: Some(80),
                operation_key: Some("op-1".to_string()),
            },
            &[],
        ),
        // The mesh default sends no launch fields: the desktop resolves its
        // own explicit > mesh > app-wide chain.
        request_fixture(
            "create_node_request_mesh_default",
            &crate::http::routes::nodes::CreateNodeRequest {
                mesh_id: 3,
                prompt: Some("Fix it".to_string()),
                provider: None,
                configuration_id: None,
                login_id: None,
                rows: Some(24),
                cols: Some(80),
                operation_key: Some("op-1".to_string()),
            },
            &[],
        ),
        request_fixture(
            "issue_spawn_request_saved_configuration",
            &crate::http::routes::issues::SpawnRequest {
                title: "Fix deadline".to_string(),
                provider: Some("claude".to_string()),
                configuration_id: Some("launch/405f11ec".to_string()),
                login_id: None,
            },
            &[],
        ),
        request_fixture(
            "issue_spawn_request_proxied",
            &crate::http::routes::issues::SpawnRequest {
                title: "Fix deadline".to_string(),
                provider: Some("claude:minimax".to_string()),
                configuration_id: None,
                login_id: None,
            },
            &[],
        ),
        request_fixture(
            "issue_spawn_request_mesh_default",
            &crate::http::routes::issues::SpawnRequest {
                title: "Fix deadline".to_string(),
                provider: None,
                configuration_id: None,
                login_id: None,
            },
            &[],
        ),
        request_fixture(
            "pull_spawn_request_saved_configuration",
            &crate::http::routes::pr::PullSpawnRequest {
                title: "Fix deadline".to_string(),
                head_ref: "feat/deadline".to_string(),
                head_sha: "abc123".to_string(),
                head_repo_owner: Some("octo".to_string()),
                head_repo_clone_url: Some("https://github.com/octo/r.git".to_string()),
                provider: Some("claude".to_string()),
                configuration_id: Some("launch/405f11ec".to_string()),
                login_id: None,
                confirm_shared_branch: None,
            },
            &[],
        ),
        request_fixture(
            "pull_spawn_request_mesh_default",
            &crate::http::routes::pr::PullSpawnRequest {
                title: "Fix deadline".to_string(),
                head_ref: "feat/deadline".to_string(),
                head_sha: "abc123".to_string(),
                head_repo_owner: Some("octo".to_string()),
                head_repo_clone_url: Some("https://github.com/octo/r.git".to_string()),
                provider: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
            },
            &[],
        ),
        // A proxied Spawn Option names its own account and has no
        // configuration of its own.
        request_fixture(
            "pull_spawn_request_proxied",
            &crate::http::routes::pr::PullSpawnRequest {
                title: "Fix deadline".to_string(),
                head_ref: "feat/deadline".to_string(),
                head_sha: "abc123".to_string(),
                head_repo_owner: Some("octo".to_string()),
                head_repo_clone_url: Some("https://github.com/octo/r.git".to_string()),
                provider: Some("claude:minimax".to_string()),
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
            },
            &[],
        ),
        request_fixture(
            "room_send_request",
            &crate::http::routes::room::RoomSendRequest {
                text: "Use the existing parser.".to_string(),
                recipients: vec![crate::models::RoomRecipient {
                    kind: crate::models::RoomRecipientKind::Node,
                    node_id: Some(17),
                }],
            },
            &[],
        ),
        request_fixture(
            "relay_send_request",
            &crate::http::routes::relay::RelaySendRequest {
                text: "Use the existing parser.".to_string(),
                targets: vec![
                    crate::models::RelayTarget {
                        kind: crate::models::RelayTargetKind::Node,
                        mesh_id: 3,
                        node_id: Some(17),
                    },
                    crate::models::RelayTarget {
                        kind: crate::models::RelayTargetKind::Mesh,
                        mesh_id: 4,
                        node_id: None,
                    },
                ],
            },
            &[],
        ),
        request_fixture(
            "relay_read_request",
            &crate::http::routes::relay::RelayReadRequest {
                mesh_id: Some(3),
                read_at: 1_793_793_650_000,
            },
            &[],
        ),
        request_fixture(
            "companion_respond_request",
            &crate::http::routes::companion::CompanionRespondRequest {
                revision: 2,
                approved: true,
            },
            &[],
        ),
        request_fixture(
            "create_pr_request",
            &crate::http::routes::pr::CreatePrRequest {
                title: "Native change".to_string(),
                body: "Explains the change".to_string(),
                node_id: 17,
                base_branch: Some("main".to_string()),
                // The same head the `pr_source` fixture previews: the create
                // body asserts the worktree is still on the branch the client
                // saw.
                head_branch: Some("topic".to_string()),
            },
            &[],
        ),
        request_fixture(
            "create_pr_request_without_base",
            &crate::http::routes::pr::CreatePrRequest {
                title: "Native change".to_string(),
                body: String::new(),
                node_id: 17,
                base_branch: None,
                head_branch: Some("topic".to_string()),
            },
            &[],
        ),
        request_fixture(
            "node_input_request",
            &crate::http::routes::nodes::InputRequest {
                seq: "yes\r".to_string(),
            },
            &[],
        ),
        request_fixture(
            "rename_node_request",
            &crate::http::routes::nodes::RenameNodeRequest {
                name: "Renamed agent".to_string(),
            },
            &[],
        ),
        request_fixture(
            "save_prompt_request",
            &crate::http::routes::prompts::SavePromptRequest {
                id: Some("prompt-review".to_string()),
                name: "Review changes".to_string(),
                body: "Review the current changes and report issues.".to_string(),
            },
            &[],
        ),
        request_fixture(
            "delete_prompt_request",
            &crate::http::routes::prompts::DeletePromptRequest {
                id: "prompt-review".to_string(),
            },
            &[],
        ),
        request_fixture(
            "issue_label_request",
            &crate::http::routes::issues::LabelRequest {
                label: "bug".to_string(),
                present: true,
            },
            &[],
        ),
        // `rows` and `cols` are route defaults: the phone sends neither.
        // `provider` is the Spawn Option the archive dialog preselected: the
        // first menu row that is available, resumable and has no saved
        // configuration of its own.
        request_fixture(
            "import_and_resume_request",
            &crate::http::routes::agent_nodes::ImportAndResumeRequest {
                cli_session_id: "saved-session".to_string(),
                branch: "topic".to_string(),
                worktree_name: Some("tree".to_string()),
                provider: Some("claude:minimax".to_string()),
                rows: 24,
                cols: 80,
            },
            &["rows", "cols"],
        ),
    ]
}

/// The directory the committed fixtures live in.
fn fixture_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(FIXTURE_DIR)
}

#[cfg(test)]
#[path = "mobile_wire_tests.rs"]
mod tests;
