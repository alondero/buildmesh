use super::*;

#[tokio::test]
async fn visibility_restore_keeps_retrying_until_the_webview_returns() {
    let attempts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let operation_attempts = std::sync::Arc::clone(&attempts);
    let result = restore_visibility_with_retries(move || {
        let operation_attempts = std::sync::Arc::clone(&operation_attempts);
        async move {
            if operation_attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 2 {
                Err("transient restore failure".to_string())
            } else {
                Ok(())
            }
        }
    })
    .await;

    assert_eq!(
        attempts.load(std::sync::atomic::Ordering::SeqCst),
        3,
        "restore must continue past the second transient failure"
    );
    assert!(result.is_ok(), "restore eventually succeeds: {result:?}");
}
