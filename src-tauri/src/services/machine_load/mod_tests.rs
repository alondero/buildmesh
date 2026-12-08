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

#[test]
fn a_root_with_a_busy_lock_keeps_its_last_pid_and_a_gone_root_is_forgotten() {
    let last = HashMap::from([(5, 20), (6, 30)]);
    let mut next = HashMap::new();
    assert_eq!(resolve_pid(5, None, &last, &mut next), Some(20));
    assert_eq!(resolve_pid(7, Some(40), &last, &mut next), Some(40));
    assert_eq!(resolve_pid(8, None, &last, &mut next), None);
    assert_eq!(next, HashMap::from([(5, 20), (7, 40)]));
}
