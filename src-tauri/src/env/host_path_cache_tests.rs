use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn host_path_cache_serves_repeat_conversions_without_recomputing() {
    let cache = HostPathCache::new(4);
    let computes = AtomicUsize::new(0);
    let convert = |path: &str| {
        cache.get_or_compute(path, || {
            computes.fetch_add(1, Ordering::SeqCst);
            format!("converted:{path}")
        })
    };
    assert_eq!(convert("/mnt/c/Users"), "converted:/mnt/c/Users");
    assert_eq!(convert("/mnt/c/Users"), "converted:/mnt/c/Users");
    assert_eq!(
        computes.load(Ordering::SeqCst),
        1,
        "the repeat conversion must be a cache hit, not a recompute"
    );
    assert_eq!(convert("/mnt/d/Code"), "converted:/mnt/d/Code");
    assert_eq!(computes.load(Ordering::SeqCst), 2);
}

#[test]
fn host_path_cache_clear_forces_recomputation_after_env_change() {
    let cache = HostPathCache::new(4);
    let mut distro = "Debian";
    let convert = |cache: &HostPathCache, distro: &str| {
        cache.get_or_compute("/home/u/repo", || format!(r"\\wsl$\{distro}\home\u\repo"))
    };
    let first = convert(&cache, distro);
    distro = "Ubuntu";
    assert_eq!(
        convert(&cache, distro),
        first,
        "without invalidation the memoised conversion is served"
    );
    cache.clear();
    assert_eq!(convert(&cache, distro), r"\\wsl$\Ubuntu\home\u\repo");
}

#[test]
fn host_path_cache_does_not_retain_a_value_computed_across_a_clear() {
    let cache = HostPathCache::new(4);
    let first = cache.get_or_compute("/home/u/repo", || {
        cache.clear();
        "stale".to_string()
    });
    assert_eq!(first, "stale", "the racing caller still gets its value");
    let computes = AtomicUsize::new(0);
    let second = cache.get_or_compute("/home/u/repo", || {
        computes.fetch_add(1, Ordering::SeqCst);
        "fresh".to_string()
    });
    assert_eq!(second, "fresh");
    assert_eq!(
        computes.load(Ordering::SeqCst),
        1,
        "the post-clear call must recompute, not serve the racing insert"
    );
}

#[test]
fn host_path_cache_is_bounded() {
    let cache = HostPathCache::new(2);
    for i in 0..5 {
        let value = cache.get_or_compute(&format!("/mnt/c/{i}"), || format!("v{i}"));
        assert_eq!(value, format!("v{i}"));
    }
    let retained = cache.entries.lock().unwrap().len();
    assert!(
        retained <= 2,
        "cache must never retain more than its capacity, got {retained}"
    );
}

#[cfg(target_os = "windows")]
#[test]
fn clear_to_host_path_cache_keeps_conversions_correct() {
    clear_to_host_path_cache();
    assert_eq!(to_host_path("/mnt/c/Users"), "C:\\Users");
}
