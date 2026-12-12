use std::path::{Path, PathBuf};

const CONSTRUCTIONS: [&str; 2] = ["RecommendedWatcher::new(", "PollWatcher::new("];
const DEFAULT_ONLY: [&str; 2] = ["recommended_watcher(", "Config::default()"];

fn production_sources(dir: &Path, found: &mut Vec<(PathBuf, String)>) {
    for entry in std::fs::read_dir(dir).expect("read source dir") {
        let path = entry.expect("source entry").path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if path.is_dir() {
            if name != "tests" {
                production_sources(&path, found);
            }
        } else if name.ends_with(".rs") && !name.ends_with("_tests.rs") && name != "tests.rs" {
            let source = std::fs::read_to_string(&path).expect("read source");
            let production = source
                .split_once("#[cfg(test)]")
                .map_or(source.as_str(), |(production, _)| production)
                .to_string();
            found.push((path, production));
        }
    }
}

#[test]
fn every_production_watcher_uses_the_change_config() {
    let mut sources = Vec::new();
    production_sources(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut sources,
    );
    let mut watchers = 0;
    for (path, production) in &sources {
        let built: usize = CONSTRUCTIONS
            .iter()
            .map(|call| production.matches(call).count())
            .sum();
        if built == 0 {
            continue;
        }
        watchers += built;
        let display = path.display();
        assert!(
            production.matches("change_watcher_config()").count() >= built,
            "{display} builds {built} notify watcher(s) without change_watcher_config()"
        );
        for call in DEFAULT_ONLY {
            assert!(
                !production.contains(call),
                "{display} builds a notify watcher with {call}, which wakes on opens"
            );
        }
    }
    assert!(
        watchers >= 2,
        "expected the git-changed and Muse watchers, found {watchers} construction(s)"
    );
}

#[cfg(target_os = "linux")]
mod inotify {
    use super::super::change_watcher_config;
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

    fn read_file(file: &Path) {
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

        let _ = std::fs::read_dir(dir.path()).unwrap().count();
        read_file(&file);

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

        let _ = std::fs::read_dir(dir.path()).unwrap().count();
        read_file(&file);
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
            read_file(&log);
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
}
