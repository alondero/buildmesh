use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::{Arc, Mutex};

type Seen = Arc<Mutex<Vec<String>>>;

fn serve(routes: Vec<(&'static str, Value)>) -> (GitHubClient, Seen) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Seen::default();
    let log = seen.clone();
    std::thread::spawn(move || {
        for socket in listener.incoming() {
            let mut socket = socket.unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if line.trim().is_empty() {
                    break;
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let mut words = request.split_whitespace();
            let method = words.next().unwrap_or_default();
            let path = words.next().unwrap_or_default().split('?').next().unwrap();
            log.lock().unwrap().push(format!(
                "{method} {path} {}",
                String::from_utf8_lossy(&body)
            ));
            let (status, answer) = routes.iter().find(|(route, _)| *route == path).map_or(
                ("404 Not Found", json!({"message": "Not Found"})),
                |(_, answer)| ("200 OK", answer.clone()),
            );
            let answer = answer.to_string();
            write!(
                socket,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            )
            .unwrap();
        }
    });
    (GitHubClient::for_test(&base, "fake").unwrap(), seen)
}

#[test]
fn an_issue_carries_its_whole_body_and_every_comment() {
    let body = "x".repeat(20_000);
    let (client, _) = serve(vec![
        (
            "/repos/acme/app/issues/7",
            json!({"number": 7, "title": "Crash", "state": "open", "html_url": "https://github.com/acme/app/issues/7",
                "user": {"login": "dana"}, "labels": [{"name": "bug"}], "assignees": [], "body": body}),
        ),
        (
            "/repos/acme/app/issues/7/comments",
            json!([{"id": 1, "user": {"login": "sam"}, "body": "Repro inside"}, {"id": 2, "user": null, "body": null}]),
        ),
    ]);

    let issue = client.issue_thread("acme", "app", 7).unwrap();

    assert_eq!(issue["body"], body);
    assert_eq!(issue["labels"], json!(["bug"]));
    assert_eq!(issue["is_pull_request"], false);
    assert_eq!(issue["comments"]["complete"], true);
    assert_eq!(issue["comments"]["items"][0]["author"], "sam");
    assert_eq!(issue["comments"]["items"][1]["body"], "");
    assert!(client.issue_thread("acme", "app", 8).is_err());
}

#[test]
fn a_pull_request_keeps_what_github_returned_when_one_part_is_refused() {
    let (client, _) = serve(vec![
        (
            "/repos/acme/app/pulls/9",
            json!({"number": 9, "title": "Fix", "state": "open", "mergeable": false, "mergeable_state": "dirty",
                "head": {"ref": "fix", "sha": "abc"}, "base": {"ref": "main"}, "body": null}),
        ),
        (
            "/repos/acme/app/pulls/9/reviews",
            json!([{"id": 1, "user": {"login": "sam"}, "state": "CHANGES_REQUESTED", "body": "Add a test"}]),
        ),
        (
            "/repos/acme/app/pulls/9/comments",
            json!([{"id": 2, "path": "a.rs", "line": null, "original_line": 14, "body": "Off by one"}]),
        ),
        (
            "/repos/acme/app/commits/abc/check-runs",
            json!({"total_count": 1, "check_runs": [{"name": "verify", "status": "completed", "conclusion": "failure", "output": {"title": "2 failed"}}]}),
        ),
    ]);

    let pull = client.pull_request_thread("acme", "app", 9).unwrap();

    assert_eq!(pull["mergeable_state"], "dirty");
    assert_eq!(pull["body"], "");
    assert_eq!(pull["reviews"]["items"][0]["state"], "CHANGES_REQUESTED");
    assert_eq!(pull["review_comments"]["items"][0]["line"], 14);
    assert_eq!(pull["checks"]["runs"]["items"][0]["conclusion"], "failure");
    assert_eq!(pull["checks"]["runs"]["items"][0]["summary"], "2 failed");
    assert!(pull["checks"]["statuses"]["unavailable"].is_string());
    assert!(pull["comments"]["unavailable"].is_string());
}

#[test]
fn an_issue_is_closed_and_reopened_and_a_pull_request_is_told_apart() {
    let (client, seen) = serve(vec![
        ("/repos/acme/app/issues/7", json!({"number": 7})),
        (
            "/repos/acme/app/issues/9",
            json!({"number": 9, "pull_request": {"url": "x"}}),
        ),
    ]);
    assert!(!client.is_pull_request("acme", "app", 7).unwrap());
    assert!(client.is_pull_request("acme", "app", 9).unwrap());
    client.set_issue_state("acme", "app", 7, false).unwrap();
    client.set_issue_state("acme", "app", 7, true).unwrap();
    assert!(client.set_issue_state("acme", "app", 8, false).is_err());
    let seen = seen.lock().unwrap();
    assert_eq!(
        seen[2],
        r#"PATCH /repos/acme/app/issues/7 {"state":"closed"}"#
    );
    assert_eq!(
        seen[3],
        r#"PATCH /repos/acme/app/issues/7 {"state":"open"}"#
    );
}
