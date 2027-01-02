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

#[test]
fn tests_that_read_the_home_directory_hold_the_env_lock() {
    fn rust_sources(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rust_sources(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }

    let reads = [
        concat!("env::var(", "\"HOME\")"),
        concat!("env::var(", "\"USERPROFILE\")"),
    ];
    let mut files = Vec::new();
    rust_sources(
        &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut files,
    );
    let mut unlocked = Vec::new();
    for file in files {
        let text = std::fs::read_to_string(&file)
            .unwrap()
            .replace("\r\n", "\n");
        for block in text.split("#[test]").skip(1) {
            let header = block.split("fn ").next().unwrap_or_default();
            if header.contains("#[ignore") {
                continue;
            }
            let body = block
                .find("\n}\n")
                .into_iter()
                .chain(block.find("\n    }\n"))
                .min()
                .map_or(block, |end| &block[..end]);
            if reads.iter().any(|read| body.contains(read)) && !body.contains("ENV_LOCK") {
                let name = body
                    .split("fn ")
                    .nth(1)
                    .and_then(|rest| rest.split('(').next())
                    .unwrap_or("?");
                unlocked.push(format!("{} {name}", file.display()));
            }
        }
    }
    assert!(
        unlocked.is_empty(),
        "these tests read the home directory without holding ENV_LOCK, so a \
         test that swaps HOME/USERPROFILE can change it between their reads:\n{}",
        unlocked.join("\n")
    );
}

#[test]
fn cursor_dir_uses_the_current_environment_home() {
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let expected = match current_env() {
        Environment::Wsl => std::env::var("HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::path::PathBuf::from("/root"))
            .join(".cursor"),
        Environment::Windows => std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| {
                let user = std::env::var("USERNAME").unwrap_or_else(|_| "Public".to_string());
                std::path::PathBuf::from(format!("C:\\Users\\{user}"))
            })
            .join(".cursor"),
    };
    assert_eq!(cursor_dir(), expected);
}

#[test]
fn grok_dir_uses_the_current_environment_home() {
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let expected = match current_env() {
        Environment::Wsl => std::env::var("HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::path::PathBuf::from("/root"))
            .join(".grok"),
        Environment::Windows => std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| {
                let user = std::env::var("USERNAME").unwrap_or_else(|_| "Public".to_string());
                std::path::PathBuf::from(format!("C:\\Users\\{user}"))
            })
            .join(".grok"),
    };
    assert_eq!(grok_dir(), expected);
}

#[test]
fn cline_dir_uses_the_current_environment_home() {
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let override_dir = std::env::var("CLINE_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let expected = match override_dir {
        Some(dir) => std::path::PathBuf::from(dir),
        None => match current_env() {
            Environment::Wsl => std::env::var("HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|_| std::path::PathBuf::from("/root"))
                .join(".cline"),
            Environment::Windows => std::env::var("USERPROFILE")
                .or_else(|_| std::env::var("HOME"))
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|_| {
                    let user = std::env::var("USERNAME").unwrap_or_else(|_| "Public".to_string());
                    std::path::PathBuf::from(format!("C:\\Users\\{user}"))
                })
                .join(".cline"),
        },
    };
    assert_eq!(cline_dir(), expected);
}

#[cfg(unix)]
#[test]
fn scripts_written_by_write_executable_run_while_other_threads_start_processes() {
    let dir = tempfile::tempdir().unwrap();
    let workers: Vec<_> = (0..16)
        .map(|worker| {
            let dir = dir.path().to_path_buf();
            std::thread::spawn(move || {
                for round in 0..60 {
                    let path = dir.join(format!("probe-{worker}-{round}"));
                    crate::env::test_helpers::write_executable(&path, "#!/bin/sh\nexit 0\n");
                    let status = std::process::Command::new(&path).status();
                    assert!(
                        status.as_ref().is_ok_and(|status| status.success()),
                        "{}: {status:?}",
                        path.display()
                    );
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
}

#[test]
fn a_guest_home_is_given_as_a_path_this_process_can_read() {
    let on_host = |home: &str, wanted: Option<&str>| {
        guest_home_on_host(PathBuf::from(home), wanted, Some("Debian"))
            .map(|path| path.to_string_lossy().into_owned())
    };
    for home in ["/home/me", "/var/lib/me"] {
        let found = on_host(home, None).unwrap();
        assert_eq!(on_host(home, Some("Debian")).as_ref(), Some(&found));
        if cfg!(windows) {
            assert!(found.starts_with(r"\\"), "{found}");
            assert!(found.ends_with(&home.replace('/', r"\")), "{found}");
            assert_eq!(on_host(home, Some("Other")), None);
        } else {
            assert_eq!(found, home);
        }
    }
}
