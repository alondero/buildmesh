use super::*;

#[test]
fn parse_blocked_by_for_drops_a_blocker_from_another_repository() {
    let body = "**Blocked by**\n----------\n\n*   [Upstream fix #481](https://github.com/other/repo/issues/481)\n";
    assert!(parse_blocked_by_for(body, Some("alondero/buildmesh")).is_empty());
}

#[test]
fn parse_blocked_by_for_keeps_bare_and_local_references() {
    let body = "**Blocked by**\n----------\n\n*   #12\n*   [Local #481](https://github.com/alondero/buildmesh/issues/481)\n*   /issues/9\n";
    assert_eq!(
        parse_blocked_by_for(body, Some("alondero/buildmesh")),
        vec![12, 481, 9]
    );
}

#[test]
fn repo_slug_of_issue_url_reads_owner_and_name() {
    assert_eq!(
        repo_slug_of_issue_url("https://github.com/alondero/buildmesh/issues/481").as_deref(),
        Some("alondero/buildmesh")
    );
    assert_eq!(
        repo_slug_of_issue_url("https://github.com/alondero/buildmesh/pull/4"),
        None
    );
    assert_eq!(repo_slug_of_issue_url("/issues/481"), None);
}

fn answer_once(
    status: &'static str,
    reply: &'static str,
) -> (String, std::thread::JoinHandle<(String, String)>) {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let served = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        let mut request_line = String::new();
        reader.read_line(&mut request_line).unwrap();
        let mut length = 0;
        loop {
            let mut header = String::new();
            reader.read_line(&mut header).unwrap();
            if header.trim().is_empty() {
                break;
            }
            if let Some((name, value)) = header.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().unwrap();
                }
            }
        }
        let mut body = vec![0; length];
        reader.read_exact(&mut body).unwrap();
        write!(
            socket,
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
            reply.len()
        )
        .unwrap();
        (
            request_line.trim().to_string(),
            String::from_utf8(body).unwrap(),
        )
    });
    (base, served)
}

#[test]
fn creating_an_issue_posts_the_draft_and_returns_its_number_and_link() {
    let (base, served) = answer_once(
        "201 Created",
        r#"{"number":12,"html_url":"https://github.com/acme/demo/issues/12","title":"ignored"}"#,
    );
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();

    let created = client
        .create_issue(
            "acme",
            "demo",
            "Retention test is flaky",
            "It fails under load.",
            &["bug".to_string()],
        )
        .unwrap();

    assert_eq!(
        created,
        Some(issues::CreatedIssue {
            number: 12,
            html_url: "https://github.com/acme/demo/issues/12".to_string(),
        })
    );
    let (request_line, body) = served.join().unwrap();
    assert_eq!(request_line, "POST /repos/acme/demo/issues HTTP/1.1");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({
            "title": "Retention test is flaky",
            "body": "It fails under load.",
            "labels": ["bug"],
        })
    );
}

#[test]
fn an_issue_without_labels_sends_no_label_list() {
    let (base, served) = answer_once(
        "201 Created",
        r#"{"number":13,"html_url":"https://github.com/acme/demo/issues/13"}"#,
    );
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();

    client
        .create_issue("acme", "demo", "Title", "Body", &[])
        .unwrap();

    let (_, body) = served.join().unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"title": "Title", "body": "Body"})
    );
}

#[test]
fn a_refused_issue_is_an_error_carrying_the_reply() {
    let (base, served) = answer_once(
        "403 Forbidden",
        r#"{"message":"Resource not accessible by personal access token"}"#,
    );
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();

    let error = client
        .create_issue("acme", "demo", "Title", "Body", &[])
        .unwrap_err();

    assert!(
        matches!(&error, GitHubError::Api(403, body) if body.contains("Resource not accessible")),
        "{error:?}"
    );
    served.join().unwrap();
}

#[test]
fn a_comment_returns_the_link_github_gives_it() {
    let (base, served) = answer_once(
        "201 Created",
        r#"{"id":5,"html_url":"https://github.com/acme/demo/issues/12#issuecomment-5"}"#,
    );
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();

    let link = client
        .post_issue_comment("acme", "demo", 12, "Seen again today.")
        .unwrap();

    assert_eq!(
        link.as_deref(),
        Some("https://github.com/acme/demo/issues/12#issuecomment-5")
    );
    let (request_line, body) = served.join().unwrap();
    assert_eq!(
        request_line,
        "POST /repos/acme/demo/issues/12/comments HTTP/1.1"
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"body": "Seen again today."})
    );
}

#[test]
fn an_issue_github_accepted_is_created_even_when_its_reply_is_unreadable() {
    let (base, served) = answer_once("201 Created", "<html>gateway</html>");
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();

    let created = client.create_issue("acme", "demo", "Title", "Body", &[]);

    assert_eq!(created.unwrap(), None);
    served.join().unwrap();
}
