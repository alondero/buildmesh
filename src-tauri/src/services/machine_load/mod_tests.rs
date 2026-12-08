use super::*;

#[test]
fn a_requested_window_is_clamped_to_the_retained_history() {
    assert_eq!(clamp_window(0), MIN_WINDOW_SECS);
    assert_eq!(clamp_window(900), 900);
    assert_eq!(clamp_window(u32::MAX), MAX_WINDOW_SECS);
}

#[test]
fn reading_the_snapshot_starts_a_live_lease() {
    let snapshot = snapshot(900);
    assert_eq!(snapshot.window_secs, 900);
    assert_eq!(snapshot.sampler.interval_secs, LIVE_INTERVAL.as_secs_f64());
    assert_eq!(
        snapshot.sampler.idle_interval_secs,
        IDLE_INTERVAL.as_secs_f64()
    );
}
