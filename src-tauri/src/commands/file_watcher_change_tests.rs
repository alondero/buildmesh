use super::change_watcher_config;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

const QUIET: Duration = Duration::from_millis(400);
const WRITE_DEADLINE: Duration = Duration::from_secs(5);

fn watch(
    path: &Path,
    mode: RecursiveMode,
    config: Config,
) -> (RecommendedWatcher, Receiver<Event>) {
    let (tx, rx) = channel();
    let mut watcher = RecommendedWatcher::new(
        move |result: Result<Event, notify::Error>| {
            if let Ok(event) = result {
                let _ = tx.send(event);
            }
        },
        config,
    )
    .expect("create watcher");
    watcher.watch(path, mode).expect("watch path");
    while rx.recv_timeout(QUIET).is_ok() {}
    (watcher, rx)
}

fn read_tree(dir: &Path, file: &Path) {
    let _ = std::fs::read_dir(dir).expect("read dir").count();
    let mut contents = String::new();
    std::fs::File::open(file)
        .expect("open file")
        .read_to_string(&mut contents)
        .expect("read file");
}

fn append(file: &Path) {
    let mut handle = std::fs::OpenOptions::new()
        .append(true)
        .open(file)
        .expect("open for append");
    handle.write_all(b"{\"turn\":1}\n").expect("append");
}

#[test]
fn default_config_wakes_on_a_read_only_open() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("tracked.txt");
    std::fs::write(&file, "seed\n").unwrap();
    let (_watcher, rx) = watch(dir.path(), RecursiveMode::Recursive, Config::default());

    read_tree(dir.path(), &file);

    assert!(
        rx.recv_timeout(QUIET).is_ok(),
        "control: notify's default config must report a read-only open on inotify"
    );
}

#[test]
fn worktree_watcher_ignores_reads_and_still_sees_writes() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("tracked.txt");
    std::fs::write(&file, "seed\n").unwrap();
    let (_watcher, rx) = watch(
        dir.path(),
        RecursiveMode::Recursive,
        change_watcher_config(),
    );

    read_tree(dir.path(), &file);
    let woke = rx.recv_timeout(QUIET).ok();
    assert!(
        woke.is_none(),
        "a read-only open woke the watcher: {woke:?}"
    );

    append(&file);
    assert!(
        rx.recv_timeout(WRITE_DEADLINE).is_ok(),
        "a write must still wake the watcher"
    );
}

#[test]
fn session_log_watcher_ignores_its_own_reads_and_still_sees_appends() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("session.jsonl");
    std::fs::write(&log, "").unwrap();
    let (_watcher, rx) = watch(&log, RecursiveMode::NonRecursive, change_watcher_config());

    for _ in 0..3 {
        let mut contents = String::new();
        std::fs::File::open(&log)
            .unwrap()
            .read_to_string(&mut contents)
            .unwrap();
    }
    let woke = rx.recv_timeout(QUIET).ok();
    assert!(
        woke.is_none(),
        "the log reader woke its own watcher: {woke:?}"
    );

    append(&log);
    assert!(
        rx.recv_timeout(WRITE_DEADLINE).is_ok(),
        "an append to the log must still wake the watcher"
    );
}

fn production_source(source: &str) -> &str {
    source
        .split_once("#[cfg(test)]")
        .map_or(source, |(production, _)| production)
}

#[test]
fn every_production_watcher_uses_the_change_config() {
    for (name, source, defaults) in [
        (
            "commands/file_watcher.rs",
            include_str!("file_watcher.rs"),
            1,
        ),
        (
            "services/muse_watcher.rs",
            include_str!("../services/muse_watcher.rs"),
            0,
        ),
    ] {
        let production = production_source(source);
        assert!(
            production.contains("change_watcher_config()"),
            "{name} must build its watcher from change_watcher_config()"
        );
        assert_eq!(
            production.matches("Config::default()").count(),
            defaults,
            "{name} builds a watcher from Config::default(), which wakes on opens"
        );
    }
}
