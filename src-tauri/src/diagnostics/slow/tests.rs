use super::*;

#[test]
fn thresholds_require_an_operation_to_exceed_the_limit() {
    let site = Location::caller();
    let mut limiter = RateLimiter::default();
    let now = Instant::now();
    for (op, ms) in [
        (Operation::DbPoolLease, 100),
        (Operation::GitSubprocess, 2000),
        (Operation::PtyWriteQueue, 500),
    ] {
        assert!(!limiter.allow(op, site, Duration::from_millis(ms), now));
        assert!(limiter.allow(op, site, Duration::from_millis(ms + 1), now));
    }
}

#[test]
fn rate_limit_is_per_call_site_and_reopens_at_the_boundary() {
    let first = Location::caller();
    let second = Location::caller();
    let mut limiter = RateLimiter::default();
    let now = Instant::now();
    let elapsed = Duration::from_secs(3);
    let op = Operation::GitSubprocess;
    assert!(limiter.allow(op, first, elapsed, now));
    assert!(limiter.allow(op, second, elapsed, now));
    assert!(!limiter.allow(
        op,
        first,
        elapsed,
        now + COOLDOWN - Duration::from_millis(1)
    ));
    assert!(limiter.allow(op, first, elapsed, now + COOLDOWN));
}
