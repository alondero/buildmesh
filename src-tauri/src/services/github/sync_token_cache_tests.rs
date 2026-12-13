use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

fn token_cache_with_fake_clock<F>(
    resolver: F,
) -> (
    TokenCache,
    std::sync::Arc<std::sync::Mutex<std::time::Instant>>,
)
where
    F: Fn() -> Result<String, GitHubError> + Send + Sync + 'static,
{
    let now = std::sync::Arc::new(std::sync::Mutex::new(std::time::Instant::now()));
    let clock = std::sync::Arc::clone(&now);
    let cache = TokenCache::for_test_with_clock_and_resolver(
        move || *clock.lock().expect("clock lock"),
        resolver,
    );
    (cache, now)
}

impl TokenCache {
    fn for_test_with_clock_and_resolver<N, F>(now_fn: N, resolve_fn: F) -> Self
    where
        N: Fn() -> Instant + Send + Sync + 'static,
        F: Fn() -> Result<String, GitHubError> + Send + Sync + 'static,
    {
        let expired = now_fn()
            .checked_sub(TOKEN_CACHE_TTL + Duration::from_secs(1))
            .unwrap_or_else(&now_fn);
        Self::new_inner(expired, Box::new(now_fn), Box::new(resolve_fn))
    }
}

#[test]
fn token_cache_resolves_once_within_ttl() {
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    let seen = std::sync::Arc::clone(&calls);
    let (cache, _now) = token_cache_with_fake_clock(move || {
        seen.fetch_add(1, Ordering::SeqCst);
        Ok("tok-1".to_string())
    });

    for _ in 0..5 {
        assert_eq!(cache.resolve().expect("token"), "tok-1");
    }
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "N consecutive resolves within the TTL must resolve the token once"
    );
}

#[test]
fn token_cache_re_resolves_after_ttl_expiry() {
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    let seen = std::sync::Arc::clone(&calls);
    let (cache, now) = token_cache_with_fake_clock(move || {
        let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(format!("tok-{n}"))
    });

    assert_eq!(cache.resolve().expect("token"), "tok-1");
    *now.lock().expect("clock lock") += TOKEN_CACHE_TTL;
    assert_eq!(
        cache.resolve().expect("token"),
        "tok-2",
        "a token at the TTL boundary is expired and must re-resolve"
    );
    assert_eq!(cache.resolve().expect("token"), "tok-2");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn token_cache_re_resolves_after_invalidate_on_401() {
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    let seen = std::sync::Arc::clone(&calls);
    let (cache, _now) = token_cache_with_fake_clock(move || {
        let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(format!("tok-{n}"))
    });

    assert_eq!(cache.resolve().expect("token"), "tok-1");
    cache.invalidate_if_matches("some-other-token");
    assert_eq!(
        cache.resolve().expect("token"),
        "tok-1",
        "invalidating a different token must not drop the cached one"
    );
    cache.invalidate_if_matches("tok-1");
    assert_eq!(
        cache.resolve().expect("token"),
        "tok-2",
        "a 401 for the cached token must force a fresh resolve"
    );
    cache.invalidate();
    assert_eq!(cache.resolve().expect("token"), "tok-3");
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[test]
fn token_cache_does_not_cache_no_token() {
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    let seen = std::sync::Arc::clone(&calls);
    let (cache, _now) = token_cache_with_fake_clock(move || {
        if seen.fetch_add(1, Ordering::SeqCst) == 0 {
            Err(GitHubError::NoToken)
        } else {
            Ok("tok-after-login".to_string())
        }
    });

    assert!(
        matches!(cache.resolve(), Err(GitHubError::NoToken)),
        "first resolve has no token"
    );
    assert_eq!(
        cache.resolve().expect("token after login"),
        "tok-after-login",
        "NoToken must not be cached, so a re-login is picked up"
    );
    assert_eq!(cache.resolve().expect("cached token"), "tok-after-login");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn token_cache_single_flights_concurrent_resolves() {
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    let entered = std::sync::Arc::new(AtomicUsize::new(0));
    let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let release_rx = std::sync::Arc::new(std::sync::Mutex::new(release_rx));
    let seen = std::sync::Arc::clone(&calls);
    let (cache, _now) = token_cache_with_fake_clock(move || {
        if seen.fetch_add(1, Ordering::SeqCst) == 0 {
            let _ = started_tx.send(());
            let _ = release_rx.lock().expect("release lock").recv();
        }
        Ok("tok-shared".to_string())
    });

    let leader_cache = cache.clone();
    let leader = std::thread::spawn(move || leader_cache.resolve());
    started_rx.recv().expect("leader started resolving");

    let mut handles = Vec::new();
    for _ in 0..4 {
        let cache = cache.clone();
        let entered = std::sync::Arc::clone(&entered);
        handles.push(std::thread::spawn(move || {
            entered.fetch_add(1, Ordering::SeqCst);
            cache.resolve()
        }));
    }
    while entered.load(Ordering::SeqCst) < 4 {
        std::thread::yield_now();
    }
    release_tx.send(()).expect("release the leader");

    assert_eq!(
        leader.join().expect("leader thread").expect("token"),
        "tok-shared"
    );
    for handle in handles {
        assert_eq!(
            handle.join().expect("resolve thread").expect("token"),
            "tok-shared"
        );
    }
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "concurrent resolves must coalesce onto one upstream resolution"
    );
}

#[test]
fn shared_http_client_is_one_instance() {
    assert!(
        std::sync::Arc::ptr_eq(&shared_http_client_arc(), &shared_http_client_arc()),
        "every GitHubClient must clone the one shared HTTP client so connections pool"
    );
}
