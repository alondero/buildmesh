use super::set_issue_label;

#[tokio::test]
async fn set_issue_label_rejects_invalid_input_without_calling_github() {
    assert!(set_issue_label(1, 0, "bug".to_string(), true)
        .await
        .is_err());
    assert!(set_issue_label(1, -1, "bug".to_string(), false)
        .await
        .is_err());
    assert!(set_issue_label(1, 1, "  ".to_string(), true).await.is_err());
    assert!(set_issue_label(1, 1, String::new(), true).await.is_err());
}
