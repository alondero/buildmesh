use super::*;

fn fixture(source: &str) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fixture.cjs");
    std::fs::write(&script, source).unwrap();
    let executable = dir.path().join(if cfg!(windows) {
        "opencode.cmd"
    } else {
        "opencode"
    });
    let wrapper = if cfg!(windows) {
        format!("@echo off\r\nnode \"{}\" %*\r\n", script.display())
    } else {
        format!("#!/bin/sh\nexec node '{}' \"$@\"\n", script.display())
    };
    crate::env::test_helpers::write_executable(&executable, wrapper);
    (dir, executable)
}

fn fixture_command(executable: &Path) -> std::process::Command {
    let recipe = SpawnRecipe {
        binary: "opencode",
        base_args: vec![],
        trailing_args: vec![],
        windows_shell: shell_for(Platform::current()),
    };
    crate::agent::spawn_environment::background_command(&recipe, Some(executable)).unwrap()
}

#[test]
fn private_commands_drain_large_stdout_and_stderr_before_exit() {
    let (_dir, executable) = fixture(
        "process.stdout.write('x'.repeat(1048576)); process.stderr.write('y'.repeat(1048576));",
    );
    let output = run_private_command(
        fixture_command(&executable),
        "large reply",
        PROBE_TIMEOUT,
        None,
    )
    .unwrap();
    assert!(output.status.success());
    assert_eq!(output.stdout, vec![b'x'; 1048576]);
    assert_eq!(output.stderr, vec![b'y'; 1048576]);
}

#[test]
fn private_commands_deliver_input_and_close_stdin() {
    let (_dir, executable) = fixture("process.stdin.pipe(process.stdout);");
    let output = run_private_command(
        fixture_command(&executable),
        "stream initialization",
        PROBE_TIMEOUT,
        Some("initialize\n"),
    )
    .unwrap();
    assert!(output.status.success());
    assert_eq!(output.stdout, b"initialize\n");
}

#[test]
fn private_commands_still_time_out_a_command_that_never_exits() {
    let (_dir, executable) = fixture("setTimeout(() => {}, 10000);");
    let error = run_private_command(
        fixture_command(&executable),
        "never-exiting fixture",
        Duration::from_secs(1),
        None,
    )
    .expect_err("a command that never exits must still time out");
    assert!(
        error.contains("timed out after 1s"),
        "unexpected error: {error}"
    );
}

#[test]
fn probe_cache_reuses_results_and_invalidates_a_changed_executable() {
    let (dir, executable) =
        fixture("require('fs').appendFileSync(__dirname+'/count','x'); console.log('2.2.3');");
    assert_eq!(probe(&executable), Some(2));
    assert_eq!(probe_version(&executable), Some((2, 2, 3)));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("count")).unwrap(),
        "x"
    );
    std::fs::write(
        dir.path().join("fixture.cjs"),
        "require('fs').appendFileSync(__dirname+'/count','x'); console.log('1.18.3');",
    )
    .unwrap();
    let modified = executable.metadata().unwrap().modified().unwrap();
    std::fs::File::options()
        .write(true)
        .open(&executable)
        .unwrap()
        .set_modified(modified + Duration::from_secs(2))
        .unwrap();
    assert_eq!(probe(&executable), Some(1));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("count")).unwrap(),
        "xx"
    );
}

#[test]
fn version_probe_removes_forced_color_from_the_child_environment() {
    let (_dir, executable) = fixture("console.log(process.env.FORCE_COLOR === undefined && process.env.NO_COLOR === '1' ? 'opencode v2.2.3' : 'unexpected probe environment');");
    let mut command = fixture_command(&executable);
    command
        .arg("--version")
        .env("FORCE_COLOR", "1")
        .env("NO_COLOR", "0");
    assert_eq!(run_version_probe(command, PROBE_TIMEOUT), Some((2, 2, 3)));
}

#[test]
fn force_color_version_output_identifies_v2() {
    assert_eq!(
        parse_version("\x1b[1mopencode\x1b[0m \x1b[2mv\x1b[0m\x1b[1m2.2.3\x1b[0m\r\n"),
        Some((2, 2, 3))
    );
}

#[test]
fn versions_are_strict_and_shared_binary_majors_stay_distinct() {
    assert_eq!(parse_version("opencode v2.2.3\r\n"), Some((2, 2, 3)));
    assert_eq!(parse_version("1.18.3\n"), Some((1, 18, 3)));
    assert_eq!(parse_version("v3.0.0"), Some((3, 0, 0)));
    for malformed in ["", "2", "opencode unknown", "error 2.2.3", "2.x.3"] {
        assert_eq!(parse_version(malformed), None);
    }
}
