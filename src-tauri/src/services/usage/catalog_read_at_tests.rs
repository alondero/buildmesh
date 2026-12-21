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
