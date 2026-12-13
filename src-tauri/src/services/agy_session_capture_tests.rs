use super::*;

#[test]
fn capture_window_extends_past_the_fast_retries() {
    let total_ms: u64 =
        RETRY_DELAYS_MS.iter().sum::<u64>() + EXTENDED_POLL_DELAY_MS * EXTENDED_POLL_COUNT as u64;
    assert!(
        total_ms >= 240_000,
        "capture must outlast a slow first transcript flush; got {total_ms} ms"
    );
    assert!(
        total_ms <= 360_000,
        "the capture window must stay bounded; got {total_ms} ms"
    );
}
