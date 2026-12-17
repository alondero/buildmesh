use super::*;

fn request(path: &str, body: &str) -> ParsedRequest {
    ParsedRequest::test_post(path, body.as_bytes())
}

fn error(response: &Response) -> serde_json::Value {
    serde_json::from_slice(response.body()).unwrap()
}

#[tokio::test]
async fn only_cancel_and_respond_are_companion_actions() {
    for path in [
        "/api/companion/task-1/close",
        "/api/companion/task-1",
        "/api/companion/",
    ] {
        let response = action(&request(path, "")).await;
        assert_eq!(response.status_code(), 404, "path: {path}");
    }
}

#[tokio::test]
async fn a_task_id_must_be_one_path_segment() {
    for path in [
        "/api/companion//cancel",
        "/api/companion//respond",
        "/api/companion/task-1/extra/respond",
    ] {
        let response = action(&request(path, r#"{"revision":1,"approved":true}"#)).await;
        assert_eq!(response.status_code(), 404, "path: {path}");
    }
}

#[tokio::test]
async fn a_malformed_respond_body_is_refused_before_the_desktop_is_consulted() {
    for body in [
        "",
        "{}",
        r#"{"revision":1}"#,
        r#"{"approved":true}"#,
        r#"{"revision":"one","approved":true}"#,
        r#"{"revision":1,"approved":true,"extra":1}"#,
    ] {
        let response = action(&request("/api/companion/task-1/respond", body)).await;
        assert_eq!(response.status_code(), 400, "body: {body}");
        assert!(error(&response)["error"].is_string(), "body: {body}");
    }
}

#[tokio::test]
async fn companion_answers_are_unavailable_until_the_desktop_is_ready() {
    let active_response = active(&ParsedRequest::test_get("/api/companion")).await;
    assert_eq!(active_response.status_code(), 503);

    let cancel = action(&request("/api/companion/task-1/cancel", "")).await;
    assert_eq!(cancel.status_code(), 503);

    let respond = action(&request(
        "/api/companion/task-1/respond",
        r#"{"revision":1,"approved":true}"#,
    ))
    .await;
    assert_eq!(respond.status_code(), 503);
}
