use super::*;

#[test]
fn is_inside_distinguishes_descendants_from_prefix_siblings() {
    let root = normalize("/repo/m/.claude/worktrees/wt-a").unwrap();

    assert!(is_inside("/repo/m/.claude/worktrees/wt-a", &root));
    assert!(is_inside("/repo/m/.claude/worktrees/wt-a/src", &root));
    assert!(is_inside(
        "/repo/m/.claude/worktrees/wt-a/src/nested/deep",
        &root
    ));
    assert!(is_inside(
        "\\repo\\m\\.claude\\worktrees\\wt-a\\src\\",
        &root
    ));

    assert!(!is_inside("/repo/m/.claude/worktrees/wt-abc", &root));
    assert!(!is_inside("/repo/m/.claude/worktrees", &root));
    assert!(!is_inside(
        "/repo/m/.claude/worktrees/wt-a-other/src",
        &root
    ));
    assert!(!is_inside("", &root));
}

#[test]
fn diagnosis_finds_a_process_working_inside_the_tree() {
    use crate::env::test_helpers::ScopedChild;
    let td = crate::env::test_helpers::TestDir::new("blockers_diag");
    let held = td.path().join("nested").join("held");
    std::fs::create_dir_all(&held).unwrap();

    #[cfg(target_os = "windows")]
    let child = {
        let mut command = crate::process_util::command_no_window("cmd");
        command
            .args(["/c", "ping -n 600 127.0.0.1"])
            .current_dir(&held)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        ScopedChild::spawn(command)
    };
    #[cfg(not(target_os = "windows"))]
    let child = {
        let mut command = crate::process_util::command_no_window("sleep");
        command
            .arg("30")
            .current_dir(&held)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        ScopedChild::spawn(command)
    };
    std::thread::sleep(std::time::Duration::from_millis(500));

    let root = normalize(&td.path().to_string_lossy()).unwrap();
    let found = diagnose_blocking_processes(&root);

    let match_row = found.iter().find(|process| process.pid == child.id());
    let Some(process) = match_row else {
        let _ = &child;
        panic!(
            "the child parked in {} must be diagnosed (found {found:?})",
            held.display()
        );
    };
    assert_eq!(
        process.reason, "working-directory",
        "the matched signal is the pinned working directory"
    );
    assert!(
        process
            .detail
            .to_lowercase()
            .replace('\\', "/")
            .contains("held"),
        "the reported path is the directory actually held, got {}",
        process.detail
    );
}

#[test]
#[cfg(target_os = "windows")]
fn diagnosis_finds_a_32_bit_process_working_inside_the_tree() {
    use crate::env::test_helpers::ScopedChild;
    let syswow = std::path::Path::new(r"C:\Windows\SysWOW64\cmd.exe");
    if !syswow.exists() {
        eprintln!("SKIP: no SysWOW64 on this Windows install");
        return;
    }
    let td = crate::env::test_helpers::TestDir::new("blockers_wow64");
    let held = td.path().join("wow64").join("held");
    std::fs::create_dir_all(&held).unwrap();

    let mut command = crate::process_util::command_no_window(syswow);
    command
        .args(["/c", "ping -n 600 127.0.0.1"])
        .current_dir(&held)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let child = ScopedChild::spawn(command);
    std::thread::sleep(std::time::Duration::from_millis(500));

    let root = normalize(&td.path().to_string_lossy()).unwrap();
    let found = diagnose_blocking_processes(&root);

    let process = found.iter().find(|process| process.pid == child.id());
    let Some(process) = process else {
        let _ = &child;
        panic!("the 32-bit child parked in {held:?} must be diagnosed (found {found:?})");
    };
    assert_eq!(
        process.reason, "working-directory",
        "the matched signal is the pinned working directory"
    );
    assert!(
        process
            .detail
            .to_lowercase()
            .replace('\\', "/")
            .contains("held"),
        "the reported path is the directory actually held, got {}",
        process.detail
    );
}

#[test]
fn diagnosis_of_an_unheld_directory_is_empty() {
    let found = diagnose_blocking_processes("buildmesh-no-such-directory-2139");
    assert!(
        found.is_empty(),
        "a path nothing references has no blockers (got {found:?})"
    );
}

#[test]
fn blocking_process_describes_itself() {
    let process = BlockingProcess {
        pid: 4242,
        name: Some("powershell.exe".to_string()),
        executable_path: Some(
            "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe".to_string(),
        ),
        reason: REASON_WORKING_DIRECTORY.to_string(),
        detail: "C:/repo/.claude/worktrees/wt-a".to_string(),
        handle_count: 1,
        exited: false,
        recommended_action: ACTION_END_PROCESS.to_string(),
    };
    assert!(
        process.describe().contains("powershell.exe")
            && process.describe().contains("4242")
            && process.describe().contains("working-directory"),
        "got: {}",
        process.describe()
    );
}

fn resident(pid: u32, reason: &'static str) -> Resident {
    Resident {
        pid,
        name: Some(format!("resident-{pid}.exe")),
        executable_path: None,
        reason,
        detail: format!("C:/repo/wt/{reason}"),
    }
}

fn held(pid: u32, path: &str) -> handles::HeldHandle {
    handles::HeldHandle {
        pid,
        value: 0x40,
        path: path.to_string(),
    }
}

#[test]
fn one_row_per_process_and_the_evidence_decides_the_recovery() {
    const SHELL: u32 = 100;
    const WATCHER: u32 = 200;
    const DEAD: u32 = 300;
    const OURSELVES: u32 = 400;
    let rows = merge_rows(
        vec![
            resident(SHELL, REASON_EXECUTABLE),
            resident(SHELL, REASON_WORKING_DIRECTORY),
            resident(DEAD, REASON_WORKING_DIRECTORY),
        ],
        &[
            held(SHELL, "C:/repo/wt"),
            held(WATCHER, "C:/repo/wt/src"),
            held(WATCHER, "C:/repo/wt/docs"),
            held(DEAD, "C:/repo/wt/src-tauri"),
            held(OURSELVES, "C:/repo/wt/.git"),
        ],
        OURSELVES,
        &|pid| pid == DEAD,
        &|pid| (Some(format!("described-{pid}.exe")), None),
    );

    let summary: Vec<(u32, &str, u32, bool, &str)> = rows
        .iter()
        .map(|row| {
            (
                row.pid,
                row.reason.as_str(),
                row.handle_count,
                row.exited,
                row.recommended_action.as_str(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            (
                SHELL,
                REASON_WORKING_DIRECTORY,
                1,
                false,
                ACTION_END_PROCESS
            ),
            (
                DEAD,
                REASON_WORKING_DIRECTORY,
                1,
                true,
                ACTION_RELEASE_HANDLES
            ),
            (
                WATCHER,
                REASON_OPEN_HANDLE,
                2,
                false,
                ACTION_RELEASE_HANDLES
            ),
            (OURSELVES, REASON_OPEN_HANDLE, 1, false, ACTION_NONE),
        ]
    );
    assert_eq!(
        rows[2].name.as_deref(),
        Some("described-200.exe"),
        "a handle-only holder is named from its process, not left anonymous"
    );
    assert_eq!(
        rows[2].detail, "C:/repo/wt/src",
        "the row shows a folder the process actually holds"
    );
}

#[cfg(target_os = "windows")]
fn sleeper_in(directory: &std::path::Path) -> crate::env::test_helpers::ScopedChild {
    let mut command = crate::process_util::command_no_window("ping");
    command
        .args(["-n", "600", "127.0.0.1"])
        .current_dir(directory)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let child = crate::env::test_helpers::ScopedChild::spawn(command);
    std::thread::sleep(std::time::Duration::from_millis(500));
    child
}

#[test]
#[cfg(target_os = "windows")]
fn a_process_that_only_holds_a_handle_inside_the_tree_is_diagnosed() {
    use crate::env::test_helpers::ScopedChild;
    let td = crate::env::test_helpers::TestDir::new("blockers_handle_only");
    let elsewhere = crate::env::test_helpers::TestDir::new("blockers_handle_only_cwd");
    let log = td.path().join("watched").join("out.log");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();

    let output = std::fs::File::create(&log).expect("create the file the child holds");
    let mut command = crate::process_util::command_no_window("ping");
    command
        .args(["-n", "600", "127.0.0.1"])
        .current_dir(elsewhere.path())
        .stdin(std::process::Stdio::null())
        .stdout(output)
        .stderr(std::process::Stdio::null());
    let child = ScopedChild::spawn(command);
    std::thread::sleep(std::time::Duration::from_millis(500));

    let found = diagnose_blocking_processes(&td.path().to_string_lossy());

    let Some(row) = found.iter().find(|row| row.pid == child.id()) else {
        panic!("the child holding {log:?} open must be diagnosed (found {found:?})");
    };
    assert_eq!(row.reason, REASON_OPEN_HANDLE);
    assert!(row.handle_count >= 1, "its open handle is counted");
    assert!(!row.exited);
    assert_eq!(row.recommended_action, ACTION_RELEASE_HANDLES);
    assert!(
        row.detail.to_lowercase().contains("out.log"),
        "the row names what is held, got {}",
        row.detail
    );
}

#[test]
#[cfg(target_os = "windows")]
fn releasing_a_holders_handles_frees_the_folder_and_leaves_it_running() {
    let td = crate::env::test_helpers::TestDir::new("blockers_release");
    let root = td.path().join("wt");
    let held = root.join("nested").join("held");
    std::fs::create_dir_all(&held).unwrap();
    let child = sleeper_in(&held);
    let staged = td.path().join("wt.moved");
    assert!(
        std::fs::rename(&root, &staged).is_err(),
        "the fixture must pin the tree before anything is released"
    );

    let nobody = release_holders_where(&root.to_string_lossy(), &|_| false);
    assert!(nobody.is_empty(), "an ineligible holder is left alone");
    assert!(
        std::fs::rename(&root, &staged).is_err(),
        "and the tree stays pinned"
    );

    let released = release_holders_where(&root.to_string_lossy(), &|pid| pid == child.id());

    let [holder] = &released[..] else {
        panic!("exactly the child must be released, got {released:?}");
    };
    assert_eq!(holder.pid, child.id());
    assert!(holder.handles >= 1);
    std::fs::rename(&root, &staged).expect("the folder is free once the handle is closed");
    assert!(
        !handles::process_has_exited(child.id()),
        "the holder itself was not ended"
    );
}

#[test]
#[cfg(target_os = "windows")]
fn only_a_process_with_an_exit_code_counts_as_exited() {
    let td = crate::env::test_helpers::TestDir::new("blockers_exited");
    let running = sleeper_in(td.path());
    assert!(!handles::process_has_exited(running.id()));

    let mut finished = crate::process_util::command_no_window("cmd")
        .args(["/c", "exit 3"])
        .spawn()
        .expect("spawn a short-lived child");
    finished.wait().expect("the short-lived child exits");
    assert!(handles::process_has_exited(finished.id()));
}

#[test]
#[cfg(target_os = "windows")]
fn releasing_handles_of_a_process_that_holds_nothing_there_is_refused() {
    let td = crate::env::test_helpers::TestDir::new("blockers_release_refuse");
    let elsewhere = crate::env::test_helpers::TestDir::new("blockers_release_refuse_cwd");
    let bystander = sleeper_in(elsewhere.path());
    let root = td.path().to_string_lossy().to_string();

    let refused = release_handles(&root, bystander.id()).unwrap_err();
    assert!(refused.contains("is no longer holding"), "got: {refused}");
    assert!(
        !handles::process_has_exited(bystander.id()),
        "the bystander is untouched"
    );
    assert!(std::fs::metadata(elsewhere.path()).is_ok());

    let own = release_handles(&root, current_pid()).unwrap_err();
    assert!(own.contains("its own handles"), "got: {own}");
}

#[test]
#[cfg(target_os = "windows")]
fn in_place_removal_is_safe_only_when_every_holder_shares_delete() {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_LIST_DIRECTORY: u32 = 0x1;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    let td = crate::env::test_helpers::TestDir::new("blockers_in_place");
    let watched = td.path().join("watched");
    std::fs::create_dir_all(&watched).unwrap();
    std::fs::write(td.path().join("locked.txt"), "x").unwrap();
    let root = td.path().to_string_lossy().to_string();

    match assess_in_place_removal(&root) {
        InPlaceRemoval::Unsafe(reason) => assert!(
            reason.contains("no visible process"),
            "an unheld tree proves nothing, got: {reason}"
        ),
        other => panic!("expected Unsafe for an unheld tree, got {other:?}"),
    }

    let _watcher = std::fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY)
        .share_mode(0x7)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(&watched)
        .expect("open a watcher-style directory handle");
    match assess_in_place_removal(&root) {
        InPlaceRemoval::Safe { holders } => assert!(
            holders
                .iter()
                .any(|holder| holder.contains(&format!("pid {}", current_pid()))),
            "the holder is named for the log, got {holders:?}"
        ),
        other => panic!("a delete-sharing holder must be Safe, got {other:?}"),
    }

    let _lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(td.path().join("locked.txt"))
        .expect("hold a file without sharing");
    match assess_in_place_removal(&root) {
        InPlaceRemoval::Unsafe(reason) => assert!(
            reason.contains("without delete sharing") && reason.contains("locked.txt"),
            "got: {reason}"
        ),
        other => panic!("a non-sharing holder must be Unsafe, got {other:?}"),
    }
}

#[test]
#[cfg(target_os = "windows")]
fn a_process_running_inside_the_tree_makes_in_place_removal_unsafe() {
    let td = crate::env::test_helpers::TestDir::new("blockers_in_place_resident");
    let held = td.path().join("held");
    std::fs::create_dir_all(&held).unwrap();
    let child = sleeper_in(&held);

    match assess_in_place_removal(&td.path().to_string_lossy()) {
        InPlaceRemoval::Unsafe(reason) => assert!(
            reason.contains("running inside the worktree")
                && reason.contains(&child.id().to_string()),
            "got: {reason}"
        ),
        other => panic!("expected Unsafe, got {other:?}"),
    }
}

#[test]
fn terminating_a_process_that_is_not_a_blocker_is_refused() {
    let td = crate::env::test_helpers::TestDir::new("blockers_refuse");
    let _held = td.path().join("refuse");
    std::fs::create_dir_all(&_held).unwrap();
    let root = td.path().to_string_lossy().to_string();

    let our_pid = current_pid();
    let result = release_blocker(&root, our_pid);
    assert!(
        result.is_err(),
        "a pid the diagnosis does not name must not be terminated"
    );
    assert!(
        result.unwrap_err().contains("is no longer holding"),
        "the refusal says why"
    );
    assert!(
        !diagnose_blocking_processes(&root)
            .iter()
            .any(|process| process.pid == our_pid),
        "the pid really is not a blocker of this tree"
    );
    assert_eq!(
        std::process::id(),
        our_pid,
        "the test process is still alive"
    );
}

fn watcher_handle(path: &str) -> handles::HeldHandle {
    handles::HeldHandle {
        pid: 4242,
        value: 0x40,
        path: path.to_string(),
    }
}

fn watcher_name(_pid: u32) -> Option<String> {
    Some("watcher.exe".to_string())
}

#[test]
fn an_incomplete_handle_scan_never_stands_in_for_the_tree_being_deletable() {
    let incomplete = handles::HandleScan {
        handles: vec![watcher_handle("c:/repo/wt/watched")],
        complete: false,
    };

    match assess_handle_scan(
        &incomplete,
        || Some("c:/repo/wt/locked.txt".to_string()),
        watcher_name,
    ) {
        InPlaceRemoval::Unsafe(reason) => assert!(
            reason.contains("c:/repo/wt/locked.txt")
                && reason.contains("without delete sharing")
                && reason.contains("could not be examined"),
            "the entry the scan never saw is what refuses the delete, got: {reason}"
        ),
        other => panic!("an undeletable entry must be Unsafe, got {other:?}"),
    }

    assert_eq!(
        assess_handle_scan(&incomplete, || None, watcher_name),
        InPlaceRemoval::Safe {
            holders: vec!["watcher.exe (pid 4242)".to_string()]
        },
        "a tree proven deletable entry by entry does not depend on the scan"
    );

    let nothing_seen = handles::HandleScan {
        handles: Vec::new(),
        complete: false,
    };
    match assess_handle_scan(&nothing_seen, || None, watcher_name) {
        InPlaceRemoval::Unsafe(reason) => {
            assert!(reason.contains("could not be examined"), "got: {reason}")
        }
        other => panic!("a failure with no visible holder must be Unsafe, got {other:?}"),
    }
}

#[test]
fn an_undeletable_entry_names_its_holder_when_the_scan_saw_it() {
    let scan = handles::HandleScan {
        handles: vec![watcher_handle("c:/repo/wt/locked.txt")],
        complete: true,
    };

    match assess_handle_scan(
        &scan,
        || Some("C:/Repo/wt/locked.txt".to_string()),
        watcher_name,
    ) {
        InPlaceRemoval::Unsafe(reason) => assert!(
            reason.contains("by watcher.exe (pid 4242)"),
            "got: {reason}"
        ),
        other => panic!("expected Unsafe, got {other:?}"),
    }
}

#[test]
fn a_holder_with_several_handles_is_described_once() {
    let scan = handles::HandleScan {
        handles: vec![
            watcher_handle("c:/repo/wt/a"),
            watcher_handle("c:/repo/wt/b"),
            watcher_handle("c:/repo/wt/c"),
        ],
        complete: true,
    };
    let lookups = std::cell::Cell::new(0);

    let verdict = assess_handle_scan(
        &scan,
        || None,
        |_pid| {
            lookups.set(lookups.get() + 1);
            Some("watcher.exe".to_string())
        },
    );

    assert_eq!(
        verdict,
        InPlaceRemoval::Safe {
            holders: vec!["watcher.exe (pid 4242)".to_string()]
        }
    );
    assert_eq!(lookups.get(), 1, "one process is looked up once");
}

#[test]
fn the_tree_walk_reports_every_kind_of_entry_it_cannot_open() {
    let td = crate::env::test_helpers::TestDir::new("blockers_walk");
    let deep = td.path().join("a").join("b");
    std::fs::create_dir_all(&deep).unwrap();
    std::fs::write(deep.join("file.txt"), "x").unwrap();
    std::fs::write(td.path().join("top.txt"), "x").unwrap();

    assert_eq!(first_undeletable_entry(td.path(), &|_path| true), None);

    let refused_file = first_undeletable_entry(td.path(), &|path| !path.ends_with("file.txt"))
        .expect("a file that cannot be opened is reported");
    assert!(refused_file.ends_with("file.txt"), "got: {refused_file}");

    let refused_directory = first_undeletable_entry(td.path(), &|path| {
        !std::path::Path::new(path).ends_with("b")
    })
    .expect("a directory that cannot be opened is reported");
    assert!(
        std::path::Path::new(&refused_directory).ends_with("b"),
        "got: {refused_directory}"
    );

    let missing = td.path().join("gone");
    assert_eq!(
        first_undeletable_entry(&missing, &|_path| true),
        Some(missing.to_string_lossy().to_string()),
        "a folder that cannot be listed is not proven deletable"
    );
}

#[test]
#[cfg(target_os = "windows")]
fn a_file_locked_deep_in_the_tree_is_found_without_any_handle_scan() {
    use std::os::windows::fs::OpenOptionsExt;
    let td = crate::env::test_helpers::TestDir::new("blockers_walk_lock");
    let deep = td.path().join("src").join("nested");
    std::fs::create_dir_all(&deep).unwrap();
    let locked = deep.join("locked.bin");
    std::fs::write(&locked, "x").unwrap();
    std::fs::write(td.path().join("free.txt"), "x").unwrap();

    assert_eq!(
        first_undeletable_entry(td.path(), &handles::can_open_for_delete),
        None,
        "an unheld tree is deletable"
    );

    let _lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x3)
        .open(&locked)
        .expect("hold a file without delete sharing");

    let refused = first_undeletable_entry(td.path(), &handles::can_open_for_delete)
        .expect("the locked file refuses the delete");
    assert!(refused.ends_with("locked.bin"), "got: {refused}");
}
