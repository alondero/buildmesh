use notify::{Config, EventKindMask};
use std::time::Duration;

pub(crate) fn change_watcher_config() -> Config {
    Config::default()
        .with_poll_interval(Duration::from_secs(2))
        .with_event_kinds(EventKindMask::CORE | EventKindMask::ACCESS_CLOSE)
}

#[cfg(test)]
#[path = "fs_watch_tests.rs"]
mod tests;
