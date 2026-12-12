use super::*;
use std::sync::atomic::AtomicUsize;
use std::sync::{mpsc, Condvar};
use std::time::Duration;

impl GhAuthCache {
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
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let (started_tx, started_rx) = mpsc::channel();
    let cache = GhAuthCache::for_test_with_auth({
        let calls = Arc::clone(&calls);
        let gate = Arc::clone(&gate);
        move || {
            calls.fetch_add(1, Ordering::SeqCst);
            let _ = started_tx.send(());
            let (lock, cv) = &*gate;
            let mut open = lock.lock().unwrap();
            while !*open {
                open = cv.wait(open).unwrap();
            }
            true
        }
    });
    let leader = {
        let c = cache.clone();
        std::thread::spawn(move || c.check())
    };
    started_rx.recv().unwrap();
    let followers: Vec<_> = (0..4)
        .map(|_| {
            let c = cache.clone();
            std::thread::spawn(move || c.check())
        })
        .collect();
    {
        let (lock, cv) = &*gate;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }
    assert!(leader.join().unwrap());
    for handle in followers {
        assert!(handle.join().unwrap());
    }
    assert_eq!(cache.misses(), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn dropped_probe_guard_wakes_waiters_with_false_and_keeps_the_old_entry() {
    let cache = GhAuthCache::for_test_with_auth(|| true);
    let flight = Arc::new(Flight::default());
    let before = {
        let mut slot = lock_ignoring_poison(&cache.0.slot);
        slot.flight = Some(Arc::clone(&flight));
        slot.stamp
    };
    let waiter = {
        let flight = Arc::clone(&flight);
        std::thread::spawn(move || flight.wait())
    };
    drop(ProbeGuard {
        inner: &cache.0,
        flight: &flight,
        result: None,
    });
    assert!(!waiter.join().unwrap());
    {
        let slot = lock_ignoring_poison(&cache.0.slot);
        assert!(slot.flight.is_none());
        assert_eq!(slot.stamp, before);
        assert!(!slot.value);
    }
    assert_eq!(cache.misses(), 0);
    assert!(cache.check());
    assert_eq!(cache.misses(), 1);
}

#[test]
fn panicking_probe_releases_followers_and_the_next_caller_probes_again() {
    let calls = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let (started_tx, started_rx) = mpsc::channel();
    let cache = GhAuthCache::for_test_with_auth({
        let calls = Arc::clone(&calls);
        let gate = Arc::clone(&gate);
        move || {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                let _ = started_tx.send(());
                let (lock, cv) = &*gate;
                let mut open = lock.lock().unwrap();
                while !*open {
                    open = cv.wait(open).unwrap();
                }
                panic!("auth probe failed");
            }
            true
        }
    });
    let leader = {
        let c = cache.clone();
        std::thread::spawn(move || c.check())
    };
    started_rx.recv().unwrap();
    let follower = {
        let c = cache.clone();
        std::thread::spawn(move || c.check())
    };
    {
        let (lock, cv) = &*gate;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }
    assert!(leader.join().is_err());
    let _ = follower.join().unwrap();
    assert!(cache.check());
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(cache.misses(), 2);
}
