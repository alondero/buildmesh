use super::*;
use crate::models::EnvType;

fn devin_db_path_for_host_with<
    F: Fn(&str) -> Option<std::ffi::OsString>,
    H: FnOnce() -> Option<PathBuf>,
    D: FnOnce() -> Option<String>,
>(
    env_type: EnvType,
    spawn_path: &str,
    get: F,
    guest_home: H,
    distro: D,
) -> Option<PathBuf> {
    let db_path = devin_db_path_with_seams(env_type, spawn_path, get, guest_home)?;
    Some(PathBuf::from(crate::env::to_host_path_with_distro(
        &db_path.to_string_lossy(),
        distro,
    )))
}

#[test]
fn devin_db_path_for_host_translates_wsl_guest_path() {
    let guest_home = || Some(std::path::PathBuf::from("/home/alond"));
    let distro = || Some("FakeDistro".to_string());
    let injected_env = |key: &str| match key {
        "USERPROFILE" => Some(r"C:\Users\dev".into()),
        "HOME" => Some("/home/dev".into()),
        "USERNAME" => Some("dev".into()),
        _ => None,
    };

    let guest = devin_db_path_for_host_with(EnvType::Wsl, "", injected_env, guest_home, distro)
        .expect("WSL guest home must resolve");
    let host_str = if cfg!(target_os = "windows") {
        r"\\wsl$\FakeDistro\home\alond\.local\share\devin\cli\sessions.db"
    } else {
        "/home/alond/.local/share/devin/cli/sessions.db"
    };
    assert_eq!(
        guest.to_string_lossy(),
        host_str,
        "WSL guest path must translate to the injected distro's UNC path"
    );

    let raw_windows = devin_db_path_with_seams(EnvType::Windows, "", injected_env, || {
        None::<std::path::PathBuf>
    })
    .expect("windows home must resolve");
    let host_windows = devin_db_path_for_host_with(
        EnvType::Windows,
        "",
        injected_env,
        || None::<std::path::PathBuf>,
        || None,
    )
    .expect("windows host-path must resolve");
    assert_eq!(raw_windows, host_windows, "Windows paths must be no-ops");
}

#[test]
fn devin_db_path_honours_the_binary_overrides() {
    let injected = |key: &str| match key {
        "DEVIN_SESSIONS_DIR" => Some(r"D:\devin-state".into()),
        _ => None,
    };
    let path =
        devin_db_path_with_seams(
            EnvType::Windows,
            "",
            injected,
            || None::<std::path::PathBuf>,
        )
        .expect("override must resolve");
    assert_eq!(
        path,
        std::path::PathBuf::from(r"D:\devin-state").join("sessions.db")
    );

    let injected = |key: &str| match key {
        "CHISEL_SESSION_DB" => Some(r"D:\devin-state\daemon.db".into()),
        _ => None,
    };
    let path =
        devin_db_path_with_seams(
            EnvType::Windows,
            "",
            injected,
            || None::<std::path::PathBuf>,
        )
        .expect("file override must resolve");
    assert_eq!(path, std::path::PathBuf::from(r"D:\devin-state\daemon.db"));
}

#[test]
fn freebuff_dir_honours_xdg_config_home_when_non_empty() {
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = tempfile::tempdir().unwrap();
    let resolved = crate::env::with_env_vars(
        &[("XDG_CONFIG_HOME", Some(dir.path().as_os_str()))],
        freebuff_dir,
    );
    assert_eq!(resolved, dir.path().join("manicode"));
}

#[test]
fn freebuff_dir_falls_back_to_the_home_config_directory_for_an_empty_override() {
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let resolved = crate::env::with_env_vars(
        &[
            ("XDG_CONFIG_HOME", Some(std::ffi::OsStr::new(""))),
            ("USERPROFILE", Some(home.as_os_str())),
            ("HOME", Some(home.as_os_str())),
        ],
        freebuff_dir,
    );
    assert_eq!(resolved, home.join(".config").join("manicode"));
}

#[test]
fn cline_db_path_appends_canonical_suffix_to_cline_dir_home() {
    let cline_dir: std::ffi::OsString = r"C:\cline-home".into();
    let path = cline_db_path_with_resolver(EnvType::Windows, "", move |key| {
        (key == "CLINE_DIR").then(|| cline_dir.clone())
    })
    .expect("CLINE_DIR must resolve to a Cline DB path");
    let expected = std::path::PathBuf::from(r"C:\cline-home")
        .join("data")
        .join("db")
        .join("sessions.db");
    assert_eq!(
        path, expected,
        "windows DB path must end in data/db/sessions.db"
    );
    assert!(
        path.ends_with("data/db/sessions.db") || path.ends_with(r"data\db\sessions.db"),
        "DB path must carry the data/db/sessions.db suffix regardless of separator"
    );
}
