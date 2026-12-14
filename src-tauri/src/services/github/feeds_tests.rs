use super::*;
use crate::services::github::tests::{fake_graphql_server, fake_node};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn fake_feed(number: i64) -> GitHubPullRequestFeed {
    GitHubPullRequestFeed {
        items: vec![GitHubPullRequest {
            number,
            title: format!("PR {number}"),
            body: String::new(),
            url: format!("https://github.com/acme/demo/pull/{number}"),
            state: "open".to_string(),
            draft: false,
            merged_at: None,
            head_ref: "feature".to_string(),
            head_repo_owner: "acme".to_string(),
            head_repo_clone_url: String::new(),
            head_sha: String::new(),
            author: "alice".to_string(),
            mergeable: None,
            mergeable_state: "unknown".to_string(),
            checks_state: None,
            review_decision: None,
        }],
        completeness: empty_feed_completeness(),
        next_cursor: None,
    }
}

fn key(state: &str) -> PullsCacheKey {
    ("acme".to_string(), "demo".to_string(), state.to_string())
}

fn cache_with_fake_clock() -> (PullsCache, Arc<Mutex<Instant>>) {
    let now = Arc::new(Mutex::new(Instant::now()));
    let clock = Arc::clone(&now);
    (
        PullsCache::for_test_with_clock(move || *clock.lock().expect("clock lock")),
        now,
    )
}

impl PullsCache {
    fn for_test_with_clock<N>(now_fn: N) -> Self
    where
        N: Fn() -> Instant + Send + Sync + 'static,
    {
        Self::new_inner(Box::new(now_fn))
    }
}

#[test]
fn pulls_cache_concurrent_threads_share_one_walk() {
    let cache = Arc::new(PullsCache::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let entered = Arc::new(AtomicUsize::new(0));
    let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let started_tx = Arc::new(Mutex::new(started_tx));
    let mut handles = Vec::new();
    for _ in 0..2 {
        let cache = Arc::clone(&cache);
        let calls = Arc::clone(&calls);
        let entered = Arc::clone(&entered);
        let started_tx = Arc::clone(&started_tx);
        let release_rx = Arc::clone(&release_rx);
        handles.push(std::thread::spawn(move || {
            entered.fetch_add(1, Ordering::SeqCst);
            cache.get_or_fetch(&key("open"), move || {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    let _ = started_tx.lock().expect("started lock").send(());
                    let _ = release_rx.lock().expect("release lock").recv();
                }
                Ok(fake_feed(9))
            })
        }));
    }
    started_rx.recv().expect("leader started the walk");
    while entered.load(Ordering::SeqCst) < 2 {
        std::thread::yield_now();
    }
    release_tx.send(()).expect("release the leader");
    for handle in handles {
        let feed = handle
            .join()
            .expect("fetch thread")
            .expect("fetch succeeds");
        assert_eq!(feed.items[0].number, 9);
    }
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "two concurrent fetches for one key must perform one upstream walk"
    );
}

#[test]
fn pulls_cache_serves_within_ttl_and_refetches_after() {
    let (cache, now) = cache_with_fake_clock();
    let calls = Arc::new(AtomicUsize::new(0));
    let fetch = |cache: &PullsCache, calls: &Arc<AtomicUsize>| {
        cache.get_or_fetch(&key("open"), || {
            let n = calls.fetch_add(1, Ordering::SeqCst) as i64 + 1;
            Ok(fake_feed(n))
        })
    };

    assert_eq!(fetch(&cache, &calls).expect("feed").items[0].number, 1);
    assert_eq!(
        fetch(&cache, &calls).expect("feed").items[0].number,
        1,
        "within the TTL the cached walk is served"
    );
    *now.lock().expect("clock lock") += PULLS_CACHE_TTL;
    assert_eq!(
        fetch(&cache, &calls).expect("feed").items[0].number,
        2,
        "at the TTL boundary the walk runs again"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn pulls_cache_keys_on_state() {
    let cache = PullsCache::new();
    let calls = Arc::new(AtomicUsize::new(0));
    for state in ["open", "closed", "open"] {
        let calls = Arc::clone(&calls);
        cache
            .get_or_fetch(&key(state), || {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(fake_feed(1))
            })
            .expect("feed");
    }
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "open and closed are different keys; the repeated open is cached"
    );
}

#[test]
fn pulls_cache_serves_stale_on_failure_and_retries_next_time() {
    let (cache, now) = cache_with_fake_clock();
    assert_eq!(
        cache
            .get_or_fetch(&key("open"), || Ok(fake_feed(3)))
            .expect("feed")
            .items[0]
            .number,
        3
    );
    *now.lock().expect("clock lock") += PULLS_CACHE_TTL + Duration::from_secs(1);

    let calls = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&calls);
    let stale = cache
        .get_or_fetch(&key("open"), move || {
            seen.fetch_add(1, Ordering::SeqCst);
            Err("upstream down".to_string())
        })
        .expect("stale feed is served when the live walk fails");
    assert_eq!(stale.items[0].number, 3);

    let seen = Arc::clone(&calls);
    let stale_again = cache
        .get_or_fetch(&key("open"), move || {
            seen.fetch_add(1, Ordering::SeqCst);
            Err("upstream still down".to_string())
        })
        .expect("stale feed is served again");
    assert_eq!(stale_again.items[0].number, 3);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "a stale serve must not refresh the stamp; the next call retries upstream"
    );
}

#[test]
fn pulls_cache_propagates_failure_without_a_cached_value() {
    let cache = PullsCache::new();
    let err = cache
        .get_or_fetch(&key("open"), || {
            Err::<GitHubPullRequestFeed, String>("upstream down".to_string())
        })
        .expect_err("no cached value means the failure surfaces");
    assert_eq!(err, "upstream down");
    let feed = cache
        .get_or_fetch(&key("open"), || Ok(fake_feed(5)))
        .expect("retry succeeds");
    assert_eq!(feed.items[0].number, 5);
}

#[test]
fn cached_walk_caches_within_ttl_against_the_fake_server() {
    let page = serde_json::Value::Array((1..=2).map(fake_node).collect::<Vec<_>>());
    let (base, count, handle) = fake_graphql_server(vec![(page, false, None)]);
    let client = GitHubClient::for_test(&base, "fake-token").expect("client");
    let cache = PullsCache::new();

    let first =
        cached_walk_all_pr_pages(&cache, &client, "acme", "demo", "open").expect("first walk");
    let second =
        cached_walk_all_pr_pages(&cache, &client, "acme", "demo", "open").expect("cached walk");

    assert_eq!(
        first.items.iter().map(|pr| pr.number).collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert_eq!(
        second.items.iter().map(|pr| pr.number).collect::<Vec<_>>(),
        first.items.iter().map(|pr| pr.number).collect::<Vec<_>>()
    );
    assert_eq!(
        count.load(Ordering::SeqCst),
        1,
        "the second /pulls within the TTL must not walk upstream again"
    );
    handle.join().expect("server");
}

#[test]
fn cached_walk_single_flights_two_concurrent_callers() {
    let page1 = serde_json::Value::Array((1..=2).map(fake_node).collect::<Vec<_>>());
    let page2 = serde_json::Value::Array(vec![fake_node(3)]);
    let (base, count, handle) = fake_graphql_server(vec![
        (page1, true, Some("cursor1".to_string())),
        (page2, false, None),
    ]);
    let client = Arc::new(GitHubClient::for_test(&base, "fake-token").expect("client"));
    let cache = Arc::new(PullsCache::new());

    let mut handles = Vec::new();
    for _ in 0..2 {
        let client = Arc::clone(&client);
        let cache = Arc::clone(&cache);
        handles.push(std::thread::spawn(move || {
            cached_walk_all_pr_pages(&cache, &client, "acme", "demo", "open")
        }));
    }
    for handle in handles {
        let feed = handle.join().expect("walk thread").expect("walk succeeds");
        assert_eq!(
            feed.items.iter().map(|pr| pr.number).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
    }
    assert_eq!(
        count.load(Ordering::SeqCst),
        2,
        "two concurrent /pulls requests must perform one upstream walk (2 pages)"
    );
    handle.join().expect("server");
}

#[test]
fn cached_walk_refetches_after_the_ttl() {
    let (cache, now) = cache_with_fake_clock();
    let page1 = serde_json::Value::Array(vec![fake_node(1)]);
    let page2 = serde_json::Value::Array(vec![fake_node(2)]);
    let (base, count, handle) =
        fake_graphql_server(vec![(page1, false, None), (page2, false, None)]);
    let client = GitHubClient::for_test(&base, "fake-token").expect("client");

    let first =
        cached_walk_all_pr_pages(&cache, &client, "acme", "demo", "open").expect("first walk");
    assert_eq!(first.items[0].number, 1);
    *now.lock().expect("clock lock") += PULLS_CACHE_TTL + Duration::from_secs(1);
    let second =
        cached_walk_all_pr_pages(&cache, &client, "acme", "demo", "open").expect("walk after TTL");
    assert_eq!(second.items[0].number, 2);
    assert_eq!(
        count.load(Ordering::SeqCst),
        2,
        "one page per walk, two walks"
    );
    handle.join().expect("server");
}

#[test]
fn pull_request_wire_row_reports_a_merge_time_only_when_merged() {
    let mut feed = fake_feed(7);
    let open = serde_json::to_value(&feed.items[0]).expect("row serialises");
    assert!(open.get("merged_at").is_none(), "absent, not null: {open}");

    feed.items[0].merged_at = Some("2026-12-14T09:30:00Z".to_string());
    let merged = serde_json::to_value(&feed.items[0]).expect("row serialises");
    assert_eq!(merged["merged_at"], "2026-12-14T09:30:00Z");

    let legacy: GitHubPullRequest =
        serde_json::from_value(open).expect("a row without the field still parses");
    assert_eq!(legacy.merged_at, None);
}
