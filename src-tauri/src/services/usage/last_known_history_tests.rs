use super::*;
use crate::services::usage::types::{UsageAmount, UsageWindow};

impl UsageLastKnownCache {
    pub(crate) fn record_many(&self, readings: &[(String, ProviderUsage)]) {
        let now = (self.0.now_fn)();
        let stamped: Vec<_> = readings
            .iter()
            .map(|(key, usage)| (key.clone(), usage.clone(), now))
            .collect();
        self.record_readings(&stamped);
    }
}

fn reading(provider: &str, used_percent: f64) -> ProviderUsage {
    ProviderUsage {
        provider: provider.to_string(),
        logged_in: true,
        windows: vec![UsageWindow {
            label: "5-hour".to_string(),
            used_percent: Some(used_percent),
            resets_at: None,
        }],
        balance: None,
        meters: vec![],
        detail: None,
        error: None,
    }
}

#[test]
fn samples_accumulate_across_restarts_and_expire() {
    let dir = tempfile::TempDir::new().unwrap();
    for (at, percent) in [(0, 10.0), (3_600, 15.0)] {
        UsageLastKnownCache::for_test(dir.path().to_path_buf(), move || at)
            .record_many(&[("codex".to_string(), reading("codex", percent))]);
    }
    let at = |now: i64| -> Vec<(i64, f64)> {
        UsageLastKnownCache::for_test(dir.path().to_path_buf(), move || now).history()["codex"]
            .iter()
            .map(|s| (s.at, s.used_percent))
            .collect()
    };
    assert_eq!(at(3_600), [(0, 10.0), (3_600, 15.0)]);
    assert_eq!(at(HISTORY_TTL_SECS + 1), [(3_600, 15.0)]);
}

#[test]
fn repeated_refreshes_keep_spaced_samples_and_the_newest() {
    let dir = tempfile::TempDir::new().unwrap();
    let latest = 30 * 60;
    for at in (0..=latest).step_by(10) {
        UsageLastKnownCache::for_test(dir.path().to_path_buf(), move || at)
            .record_many(&[("codex".to_string(), reading("codex", at as f64 / 100.0))]);
    }
    let history = UsageLastKnownCache::for_test(dir.path().to_path_buf(), move || latest).history();
    let times: Vec<i64> = history["codex"].iter().map(|s| s.at).collect();
    assert_eq!(times.first(), Some(&0));
    assert_eq!(times.last(), Some(&latest));
    assert!(times.len() <= 8, "bounded, got {times:?}");
}

#[test]
fn a_file_written_before_history_existed_still_loads() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(
        dir.path().join(CACHE_FILE),
        r#"{"version":1,"entries":{"agy":{"cachedAt":0,"usage":{"provider":"agy","loggedIn":true,"windows":[{"label":"Weekly","usedPercent":4.0,"resetsAt":null}],"detail":null,"error":null}}}}"#,
    )
    .unwrap();
    let cache = UsageLastKnownCache::for_test(dir.path().to_path_buf(), || 60);
    assert_eq!(cache.snapshot()["agy"].cached_at, 0);
    assert!(cache.history()["agy"].is_empty());
}

#[test]
fn explicit_meters_are_sampled_by_position() {
    let mut usage = reading("cursor", 1.0);
    usage.windows.clear();
    usage.meters = vec![
        UsageMeter::Unlimited,
        UsageMeter::Metered {
            amount: UsageAmount {
                used: 5.0,
                limit: Some(20.0),
                remaining: None,
                unit: "USD".to_string(),
                used_percent: Some(25.0),
                resets_at: None,
            },
        },
    ];
    let cache = UsageLastKnownCache::for_test_in_memory();
    cache.record_many(&[("cursor".to_string(), usage)]);
    let history = cache.history();
    assert_eq!(history["cursor"].len(), 1);
    assert_eq!(history["cursor"][0].meter, "meter:1");
    assert_eq!(history["cursor"][0].used_percent, 25.0);
}

#[test]
fn a_reading_is_sampled_once_at_its_own_time_whoever_records_it() {
    let dir = tempfile::TempDir::new().unwrap();
    let cache = UsageLastKnownCache::for_test(dir.path().to_path_buf(), || 1_000);
    let record = |percent, at| {
        cache.record_readings(&[("codex".to_string(), reading("codex", percent), at)]);
    };
    record(10.0, 100);
    record(10.0, 100);
    record(5.0, 50);
    record(20.0, 900);
    let times: Vec<_> = cache.history()["codex"]
        .iter()
        .map(|s| (s.at, s.used_percent))
        .collect();
    assert_eq!(times, [(100, 10.0), (900, 20.0)]);
    assert_eq!(cache.snapshot()["codex"].cached_at, 900);
}

#[test]
fn a_clock_set_back_does_not_block_new_readings() {
    let dir = tempfile::TempDir::new().unwrap();
    UsageLastKnownCache::for_test(dir.path().to_path_buf(), || 9_000)
        .record_many(&[("codex".to_string(), reading("codex", 10.0))]);
    let cache = UsageLastKnownCache::for_test(dir.path().to_path_buf(), || 1_000);
    cache.record_many(&[("codex".to_string(), reading("codex", 20.0))]);
    assert_eq!(cache.snapshot()["codex"].cached_at, 1_000);
    assert_eq!(cache.history()["codex"].len(), 1);
}
