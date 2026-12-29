use super::*;
use crate::services::claude_cloud::pull_requests::tests::pull;
use crate::services::github::tests::{fake_server, Scripted};

const ID: &str = "163cab1c510f4c9e95f41bcac368287e";

fn pr(author: &str, branch: &str, body: &str) -> PullRequest {
    let mut value = pull(7, "acme/demo", branch, "abc", body);
    value["user"]["login"] = author.into();
    serde_json::from_value(value).unwrap()
}

fn found(pr: &PullRequest) -> Option<DevinPullRequest> {
    recognize(pr, "acme", "demo", &MeshSessions::default())
}

#[test]
fn the_devin_app_is_recognized_with_or_without_a_link() {
    let body = format!("Link to Devin session: {}", session_url(ID));
    let linked = found(&pr(APP_LOGIN, "devin/1796751788-x", &body)).unwrap();
    assert_eq!(linked.session_id.as_deref(), Some(ID));
    assert!(linked.opened_by_app);

    let bare = found(&pr(APP_LOGIN, "fix/x", "")).unwrap();
    assert_eq!(bare.session_id, None);
}

#[test]
fn a_person_needs_both_the_branch_and_the_session_link() {
    let desktop = format!("https://app.devin.ai/desktop/session/{ID}?variant=devin");
    let opened = found(&pr("owner", "devin/x", &desktop)).unwrap();
    assert_eq!(opened.session_id.as_deref(), Some(ID));
    assert!(!opened.opened_by_app);

    assert_eq!(found(&pr("owner", "feature/x", &desktop)), None);
    let badge = "https://app.devin.ai/review/acme/demo/pull/7";
    assert_eq!(found(&pr("owner", "devin/x", badge)), None);
}

#[test]
fn forks_and_drafts_are_skipped() {
    let mut fork = pr(APP_LOGIN, "devin/x", "");
    fork.head_repo_clone_url = "https://github.com/stranger/demo.git".into();
    assert_eq!(found(&fork), None);
    let mut draft = pr(APP_LOGIN, "devin/x", "");
    draft.draft = true;
    assert_eq!(found(&draft), None);
}

fn deliver(status: u16) -> Delivery {
    let (base, _, server) = fake_server(vec![Scripted::Status(status, "{}")]);
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();
    let delivery = send(&client, "acme", "demo", Some("7"), "Fix it");
    server.join().unwrap();
    delivery
}

#[test]
fn only_a_definite_rejection_is_a_refusal() {
    assert_eq!(deliver(201), Delivery::Sent);
    assert!(matches!(deliver(403), Delivery::Refused(_)));
    assert!(matches!(deliver(502), Delivery::Unknown(_)));
    assert!(matches!(deliver(408), Delivery::Unknown(_)));
}

#[test]
fn a_message_without_a_target_or_text_is_refused() {
    let client = GitHubClient::for_test("http://127.0.0.1:1", "fake-token").unwrap();
    let send = |number, text| send(&client, "acme", "demo", number, text);
    assert!(matches!(send(None, "Fix it"), Delivery::Refused(_)));
    assert!(matches!(send(Some("7"), " "), Delivery::Refused(_)));
    assert!(matches!(send(Some("7"), "Fix it"), Delivery::Refused(_)));
}
