#[cfg(target_os = "windows")]
use super::*;

#[ignore = "requires a live WSL distribution; run with `cargo test -- --ignored`"]
#[cfg(target_os = "windows")]
#[test]
fn cline_db_path_for_host_against_a_live_wsl_distro() {
    use crate::models::EnvType;

    match wsl_test_probe() {
        WslTestProbe::Ready => {}

        WslTestProbe::Unavailable(reason) => {
            panic!("live WSL probe failed on a host running an --ignored test: {reason}");
        }
    }

    let raw_windows =
        cline_db_path_for_env(EnvType::Windows, "").expect("windows home must resolve");

    let host_windows =
        cline_db_path_for_host(EnvType::Windows, "").expect("windows host-path must resolve");

    assert_eq!(raw_windows, host_windows, "Windows paths must be no-ops");

    let guest = cline_db_path_for_env(EnvType::Wsl, "/home/alond/repo")
        .expect("WSL guest home must resolve");

    let host = cline_db_path_for_host(EnvType::Wsl, "/home/alond/repo")
        .expect("WSL host-path must resolve");

    let host_str = host.to_string_lossy();

    assert_ne!(
        guest, host,
        "WSL host-path must differ from raw guest path (UNC translation)"
    );

    assert!(
        host_str.starts_with("\\\\wsl") || host_str.starts_with("//wsl"),
        "WSL host-path must start with the UNC prefix; got: {host_str}"
    );
}

#[cfg(target_os = "windows")]
fn wsl_test_probe() -> WslTestProbe {
    use std::time::Duration;

    const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

    let Some(distro) = super::detect_default_wsl_distro() else {
        return WslTestProbe::Unavailable(
            "no WSL distribution is registered (the WSL2 feature or kernel may be missing)".into(),
        );
    };

    let mut command = crate::process_util::command_no_window("wsl.exe");

    command.args(["-d", &distro, "--", "sh", "-c", "true"]);

    match crate::process_util::run_command_with_timeout(
        command,
        "WSL test gate probe",
        PROBE_TIMEOUT,
    ) {
        Ok(output) if output.status.success() => WslTestProbe::Ready,

        Ok(output) => WslTestProbe::Unavailable(format!(
            "wsl.exe could not start {distro}: exit {}",
            output.status
        )),

        Err(error) => WslTestProbe::Unavailable(format!("wsl.exe is not usable here: {error}")),
    }
}

#[cfg(target_os = "windows")]
enum WslTestProbe {
    Ready,

    Unavailable(String),
}
