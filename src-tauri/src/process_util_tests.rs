//! Tests for the process-tree kill seam in `process_util`.
//!
//! Run with: cd src-tauri && cargo test process_util::process_util_tests

use super::*;

#[cfg(windows)]
fn removed_within(dir: &std::path::Path, bound: std::time::Duration) -> std::io::Result<()> {
    let deadline = std::time::Instant::now() + bound;
    loop {
        match std::fs::remove_dir(dir) {
            Ok(()) => return Ok(()),
            Err(error) if std::time::Instant::now() >= deadline => return Err(error),
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(50)),
        }
    }
}

#[cfg(windows)]
#[test]
fn a_command_past_its_deadline_takes_its_orphaned_descendants_with_it() {
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("pinned");
    std::fs::create_dir(&dir).unwrap();
    let mut cmd = command_no_window("cmd");
    cmd.args([
        "/d",
        "/q",
        "/c",
        "ping -n 2 127.0.0.1 >nul & cmd /d /c start /b ping -n 600 127.0.0.1 >nul 2>nul & ping -n 600 127.0.0.1 >nul",
    ])
    .current_dir(&dir);

    let error = run_command_with_timeout(cmd, "hung tree", Duration::from_secs(3))
        .expect_err("a command past its deadline must not report success");
    assert!(error.contains("timed out"), "got: {error}");
    removed_within(&dir, Duration::from_secs(20))
        .expect("the orphaned descendant must die with the timed-out command");
}

#[cfg(windows)]
#[test]
fn a_command_that_finishes_leaves_its_background_descendants_running() {
    use std::os::windows::process::CommandExt;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("background-finished");
    let mut cmd = command_no_window("cmd");
    cmd.current_dir(root.path()).raw_arg(
        "/d /q /c start /b cmd /d /c \"ping -n 2 127.0.0.1 >nul & echo done>background-finished\" >nul 2>nul",
    );

    let output = run_command_with_timeout(cmd, "detaching command", Duration::from_secs(30))
        .expect("the command finishes inside its deadline");
    assert!(output.status.success());
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while !marker.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        marker.exists(),
        "the background process the command left running must finish its work"
    );
}

/// The Job Object is the containment boundary, and it must be terminated even
/// when the caller knows no pid. A shell that already exited leaves
/// `process_id()` empty while the descendants it spawned keep running, and
/// those descendants are the processes that pin a worktree's directory - so
/// gating the termination on a pid let exactly the processes the job exists
/// to contain survive.
///
/// The test contains a real process and terminates the job with no pid at
/// all: with the termination gated on the pid, nothing kills the process and
/// the assertion fails.
#[cfg(windows)]
#[test]
fn the_job_is_terminated_even_when_no_pid_is_known() {
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let mut child = command_no_window("cmd")
        .args(["/d", "/q", "/c", "ping -n 30 127.0.0.1 > nul"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn a process to contain");
    let job = JobHandle::contain(child.id()).expect("contain the spawned process");
    assert!(
        job.active_process_count().unwrap_or(0) >= 1,
        "the spawned process must be inside the job"
    );

    // No pid at all: the job alone has to end the process.
    kill_process_tree_contained(Some(&job), None);

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut status = child.try_wait().unwrap();
    while status.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        status = child.try_wait().unwrap();
    }
    assert!(
        status.is_some(),
        "the contained process must be terminated by the job alone"
    );
    let _ = child.wait();
}

#[test]
fn run_command_with_timeout_kills_long_running_child() {
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("child-finished");
    #[cfg(target_os = "windows")]
    let cmd = {
        let mut c = command_no_window("cmd");
        c.args([
            "/d",
            "/q",
            "/c",
            &format!(
                "ping -n 13 127.0.0.1 >nul & echo survived>\"{}\"",
                marker.display()
            ),
        ]);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let cmd = {
        let mut c = command_no_window("sh");
        c.args(["-c", &format!("sleep 12; : > '{}'", marker.display())]);
        c
    };

    let result = run_command_with_timeout(cmd, "test hang", Duration::from_secs(1));

    assert!(result.is_err(), "expected timeout Err, got {result:?}");
    let msg = result.unwrap_err();
    assert!(
        msg.contains("timed out") && msg.contains("test hang"),
        "error must identify the operation and the timeout, got: {msg}"
    );
    assert!(
        !marker.exists(),
        "expected the deadline to kill the child before it exited naturally"
    );
}

#[test]
fn prefers_the_native_git_over_the_msys_shim() {
    let shim = std::path::PathBuf::from("/git/usr/bin/git");
    let native = std::path::PathBuf::from("/git/cmd/git.exe");
    assert_eq!(
        prefer_native_git(shim.clone(), [], &|path| path == native.as_path()),
        native
    );
    assert_eq!(prefer_native_git(shim.clone(), [], &|_| false), shim);
    let already_native = std::path::PathBuf::from("/git/cmd/git.exe");
    assert_eq!(
        prefer_native_git(already_native.clone(), [], &|_| true),
        already_native
    );
    let plain_git = std::path::PathBuf::from("/opt/git/bin/git");
    assert_eq!(
        prefer_native_git(plain_git.clone(), [], &|_| true),
        plain_git
    );
}

#[test]
fn a_standalone_msys_git_yields_to_a_native_git_elsewhere() {
    let msys = std::path::PathBuf::from("/devkitPro/msys2/usr/bin/git.exe");
    let other_msys = std::path::PathBuf::from("/other/usr/bin/git.exe");
    let native = std::path::PathBuf::from("/Program Files/Git/cmd/git.exe");
    let candidates = [msys.clone(), other_msys, native.clone()];
    assert_eq!(
        prefer_native_git(msys.clone(), candidates.clone(), &|path| path
            != std::path::Path::new("/devkitPro/msys2/cmd/git.exe")),
        native
    );
    assert_eq!(
        prefer_native_git(msys.clone(), candidates, &|path| path != native
            && !path.ends_with("cmd/git.exe")),
        msys
    );
}
