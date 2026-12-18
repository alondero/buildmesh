use super::*;
use crate::db::test_support::isolated;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expected {
    merged: Vec<i64>,
    opened: Vec<i64>,
    questions: Vec<String>,
    finished: Vec<String>,
    failed: Vec<String>,
    circuits: serde_json::Value,
    updates: usize,
    open_now: Vec<i64>,
}

#[derive(serde::Deserialize)]
struct Fixture {
    since: i64,
    until: i64,
    messages: Vec<RoomMessage>,
    expected: Expected,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("fixtures/mesh_room_digest.json")).unwrap()
}

fn numbers(messages: &[RoomMessage]) -> Vec<i64> {
    messages
        .iter()
        .map(|message| message.pr.as_ref().unwrap().number)
        .collect()
}

fn ids(messages: &[RoomMessage]) -> Vec<String> {
    messages.iter().map(|message| message.id.clone()).collect()
}

#[test]
fn the_report_counts_what_the_chat_recap_counts_for_the_same_window() {
    let Fixture {
        since,
        until,
        messages,
        expected,
    } = fixture();

    let digest = digest(&messages, since, until);

    assert_eq!(numbers(&digest.merged), expected.merged);
    assert_eq!(numbers(&digest.opened), expected.opened);
    assert_eq!(ids(&digest.questions), expected.questions);
    assert_eq!(ids(&digest.finished), expected.finished);
    assert_eq!(ids(&digest.failed), expected.failed);
    assert_eq!(
        serde_json::to_value(digest.circuits).unwrap(),
        expected.circuits
    );
    assert_eq!(digest.updates, expected.updates);
    assert_eq!(numbers(&open_now(&messages)), expected.open_now);
}

#[test]
fn the_report_states_its_counts_and_window_for_the_model() {
    let Fixture { messages, .. } = fixture();
    let now = 300;

    let report = summarize(&messages, ReportWindow::Hour, now);

    assert_eq!(report["since_ms"], now - 3_600_000);
    assert_eq!(report["until_ms"], now);
    assert_eq!(report["pull_requests"]["merged_count"], 2);
    assert_eq!(report["pull_requests"]["open_now_count"], 4);
    assert_eq!(report["pull_requests"]["merged"][0]["number"], 40);
    assert_eq!(
        report["pull_requests"]["merged"][0]["url"],
        "https://github.com/octo/repo/pull/40"
    );
    assert_eq!(
        report["circuit_runs"],
        serde_json::json!({"total": 5, "completed": 3, "failed": 1, "cancelled": 1})
    );
    assert_eq!(report["questions"][0]["node_id"], 1);
    assert_eq!(report["questions"][0]["text"], "Old or new parser?");
    assert_eq!(report["failed"][0]["node"], "old-node");
}

#[test]
fn today_starts_at_local_midnight_and_the_other_windows_are_fixed_spans() {
    use chrono::{Local, TimeZone, Timelike};
    let now = Local
        .with_ymd_and_hms(2026, 12, 18, 15, 30, 0)
        .single()
        .unwrap();
    let now_ms = now.timestamp_millis();

    let midnight = Local
        .timestamp_millis_opt(ReportWindow::Today.since(now_ms))
        .single()
        .unwrap();
    assert_eq!(midnight.date_naive(), now.date_naive());
    assert_eq!(
        (midnight.hour(), midnight.minute(), midnight.second()),
        (0, 0, 0)
    );
    assert_eq!(ReportWindow::Hour.since(now_ms), now_ms - 3_600_000);
    assert_eq!(ReportWindow::Day.since(now_ms), now_ms - 86_400_000);
    assert_eq!(ReportWindow::default(), ReportWindow::Today);
}

#[test]
fn a_report_reads_the_mesh_room_it_was_asked_for() {
    let _db = isolated();
    let mesh = crate::db::create_mesh("room", "C:/room").unwrap();
    let other = crate::db::create_mesh("other", "C:/other").unwrap();
    let Fixture { messages, .. } = fixture();
    for message in &messages {
        crate::db::append_room_message(mesh.id, message, false, &[]).unwrap();
    }

    let own = report(mesh.id, ReportWindow::Hour, 300).unwrap();
    let foreign = report(other.id, ReportWindow::Hour, 300).unwrap();

    assert_eq!(own["circuit_runs"]["total"], 5);
    assert_eq!(foreign["circuit_runs"]["total"], 0);
    assert_eq!(foreign["pull_requests"]["open_now_count"], 0);
    assert!(report(other.id + 1000, ReportWindow::Hour, 300).is_err());
}

#[test]
fn the_report_describes_its_source_as_the_room_is_kept_today() {
    let report = summarize(&[], ReportWindow::Hour, 10_000_000);
    let source = report["source"].as_str().unwrap();
    assert!(
        source.contains(&format!(
            "{} messages",
            crate::db::mesh_room::ROOM_RETENTION
        )),
        "{source}"
    );
    assert!(!source.contains("while the chat is open"), "{source}");
}
