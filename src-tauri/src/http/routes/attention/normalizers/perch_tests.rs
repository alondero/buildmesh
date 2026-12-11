#[test]
fn replay() {
    super::super::replay(
        "perch",
        include_str!("../../../../../tests/fixtures/attention/perch.json"),
    );
}

#[test]
fn a_blocked_report_keeps_its_message_and_an_empty_one_is_dropped() {
    let detail = |message: &str| {
        let value = serde_json::json!({ "hook_event_name": "blocked", "message": message });
        super::super::normalize(Some(&value), "perch", |_| None)
            .classified
            .detail
    };
    assert_eq!(
        detail("  Waiting for   your answer ").message.as_deref(),
        Some("Waiting for your answer")
    );
    assert_eq!(detail("   ").message, None);
}
