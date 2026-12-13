use super::*;

#[test]
fn fresh_snapshot_skips_a_background_fetch() {
    assert_eq!(
        refresh_decision(Some(Duration::from_secs(1)), PROBE_FETCH_TTL, false),
        RefreshDecision::ServeCached
    );
}

#[test]
fn ttl_expiry_starts_a_fetch() {
    assert_eq!(
        refresh_decision(Some(PROBE_FETCH_TTL), PROBE_FETCH_TTL, false),
        RefreshDecision::FetchNow,
        "age equal to the TTL is expired"
    );
    assert_eq!(
        refresh_decision(
            Some(PROBE_FETCH_TTL - Duration::from_nanos(1)),
            PROBE_FETCH_TTL,
            false
        ),
        RefreshDecision::ServeCached
    );
}

#[test]
fn cold_start_starts_a_fetch() {
    assert_eq!(
        refresh_decision(None, PROBE_FETCH_TTL, false),
        RefreshDecision::FetchNow
    );
}

#[test]
fn in_flight_refresh_coalesces_when_the_snapshot_is_stale() {
    assert_eq!(
        refresh_decision(Some(PROBE_FETCH_TTL), PROBE_FETCH_TTL, true),
        RefreshDecision::JoinInFlight
    );
    assert_eq!(
        refresh_decision(None, PROBE_FETCH_TTL, true),
        RefreshDecision::JoinInFlight,
        "a second caller must not start its own fetch"
    );
}

#[test]
fn fresh_snapshot_is_served_even_if_another_refresh_is_in_flight() {
    assert_eq!(
        refresh_decision(Some(Duration::from_secs(5)), PROBE_FETCH_TTL, true),
        RefreshDecision::ServeCached
    );
}
