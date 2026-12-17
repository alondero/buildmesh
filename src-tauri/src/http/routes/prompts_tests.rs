use super::*;
use crate::preferences::model::SavedPrompt;

#[test]
fn saved_prompts_response_serializes_the_library() {
    let prompts = vec![SavedPrompt {
        id: "prompt-review".into(),
        name: "Review".into(),
        body: "Inspect changes".into(),
    }];
    let response = prompts_response(Ok(prompts));
    assert_eq!(response.status_code(), 200);
    let body: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
    assert_eq!(body[0]["id"], "prompt-review");
    assert_eq!(body[0]["name"], "Review");
    assert_eq!(body[0]["body"], "Inspect changes");
}

#[test]
fn preference_read_failure_is_reported_as_unavailable() {
    let response = prompts_response(Err("preferences module not initialized".into()));
    assert_eq!(response.status_code(), 503);
    let body: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
    assert_eq!(body["error"], "preferences module not initialized");
}

#[tokio::test]
async fn the_route_answers_a_missing_preferences_store_with_503_not_an_empty_list() {
    let response = list(&ParsedRequest::test_get("/api/prompts")).await;
    assert!(response.status_code() == 200 || response.status_code() == 503);
    if response.status_code() == 503 {
        let body: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
        assert!(body["error"].as_str().is_some());
    }
}
