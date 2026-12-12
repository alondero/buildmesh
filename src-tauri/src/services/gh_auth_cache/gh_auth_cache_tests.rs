//! Tests for `GhAuthCache`: TTL, backdating, clock control, and single-flight.

use super::*;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

impl GhAuthCache {
    /// Expire the entry so the next `check()` is a miss.
    pub fn expire_for_test(&self) {
        let mut slot = lock_ignoring_poison(&self.0.slot);
        let now = (self.0.now_fn)();
        slot.stamp = now - GH_AUTH_CACHE_TTL - Duration::from_secs(1);
    }
}

#[test]
fn new_starts_expired_with_zero_misses() {
    let cache = GhAuthCache::new();
    assert_eq!(cache.misses(), 0);
    let _ = cache.check();
    assert_eq!(cache.misses(), 1);
}

#[test]
fn hits_within_ttl() {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&calls);
    let cache = GhAuthCache::for_test_with_auth(move || {
        c.fetch_add(1, Ordering::SeqCst);
        true
    });
    for _ in 0..5 {
        assert!(cache.check());
    }
    assert_eq!(cache.misses(), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn expires_via_backdate() {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&calls);
    let cache = GhAuthCache::for_test_with_auth(move || {
        c.fetch_add(1, Ordering::SeqCst);
        true
    });
    assert!(cache.check());
    assert_eq!(cache.misses(), 1);
    cache.expire_for_test();
    assert!(cache.check());
    assert_eq!(cache.misses(), 2);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn controllable_now_advances_ttl() {
    let now_slot = Arc::new(Mutex::new(Instant::now()));
    let slot_clone = Arc::clone(&now_slot);
    let now_fn = move || *slot_clone.lock().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&calls);
    let cache = GhAuthCache::for_test_with_clock_and_auth(now_fn, move || {
        c.fetch_add(1, Ordering::SeqCst);
        false
    });
    let _ = cache.check();
    assert_eq!(cache.misses(), 1);
    let _ = cache.check();
    assert_eq!(cache.misses(), 1);
    {
        let mut guard = now_slot.lock().unwrap();
        *guard += GH_AUTH_CACHE_TTL + Duration::from_secs(1);
    }
    let _ = cache.check();
    assert_eq!(cache.misses(), 2);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn clone_shares_state() {
    let cache = GhAuthCache::for_test_with_auth(|| true);
    let cloned = cache.clone();
    assert!(cache.check());
    assert_eq!(cache.misses(), 1);
    assert!(cloned.check());
    assert_eq!(cloned.misses(), 1);
}

#[test]
fn concurrent_callers_coalesce_to_single_miss() {
    let calls = Arc::new(AtomicUsize::new(0));
    let cache = GhAuthCache::for_test_with_auth({
        let calls = Arc::clone(&calls);
        move || {
            std::thread::sleep(Duration::from_millis(80)); // allow-timing-assertion: widens the window so callers join the in-flight probe; asserts on the miss count, not timing
            calls.fetch_add(1, Ordering::SeqCst);
            true
        }
    });
    let mut handles = Vec::new();
    for _ in 0..5 {
        let c = cache.clone();
        handles.push(std::thread::spawn(move || c.check()));
    }
    for h in handles {
        assert!(h.join().unwrap());
    }
    assert_eq!(
        cache.misses(),
        1,
        "5 concurrent callers on a cold cache must coalesce to 1 miss"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}
