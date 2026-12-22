use super::*;
use crate::services::usage::adapter::UsageIdentityFingerprint;

#[test]
fn a_cache_hit_keeps_the_time_the_provider_was_read() {
    let identity = || UsageIdentityFingerprint::new("read_at_test", b"only-this-test");
    let outcome = || UsageOutcome::Reading {
        windows: Vec::new(),
        balance: None,
        meters: Vec::new(),
        detail: None,
    };
    let usage = outcome().into_usage("codex");
    crate::services::usage::cache::USAGE_CACHE.set("codex", identity(), usage, 42);
    let read = |force| cached_with_identity("codex", identity(), force, outcome).read_at;
    assert_eq!(read(false), 42);
    assert!(read(true) > 42);
}

#[test]
fn a_coalesced_follower_reports_when_its_leader_read_the_provider() {
    let cache = &*crate::services::usage::cache::USAGE_CACHE;
    let identity = UsageIdentityFingerprint::new("follower_read_at_test", b"only-this-test");
    let FlightTicket::Leader(flight) = cache.join_flight("codex", &identity) else {
        panic!("nothing else uses this identity");
    };
    let leader = LeaderGuard::new(cache, "codex", &identity, flight.clone());
    let unjoined = std::sync::Arc::strong_count(&flight);

    std::thread::scope(|scope| {
        let follower = scope.spawn(|| {
            cached_with_identity("codex", identity.clone(), true, || {
                panic!("a follower must not contact the vendor")
            })
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while std::sync::Arc::strong_count(&flight) == unjoined {
            assert!(
                std::time::Instant::now() < deadline,
                "follower never joined"
            );
            std::thread::yield_now();
        }
        let outcome = UsageOutcome::Unavailable {
            reason: "test".into(),
        };
        let usage = outcome.clone().into_usage("codex");
        leader.complete((outcome, usage, 42));
        assert_eq!(follower.join().unwrap().read_at, 42);
    });
}
