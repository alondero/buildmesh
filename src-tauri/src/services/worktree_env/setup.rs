use crate::models::EnvType;
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub const SETUP_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const TAIL_BYTES: u64 = 4_096;
const TAIL_LINES: usize = 20;
const GIT_ENVIRONMENT: [&str; 5] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_COMMON_DIR",
];

pub fn fingerprint(command: &str) -> String {
    let digest = Sha256::digest(command.trim().as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn shell_command(command: &str, env_type: EnvType) -> Command {
    if env_type == EnvType::Wsl && cfg!(target_os = "windows") {
        let mut cmd = crate::process_util::command_no_window("wsl.exe");
        cmd.args(["-e", "sh", "-lc", command]);
        return cmd;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = crate::process_util::command_no_window("cmd.exe");
        cmd.raw_arg("/d /s /c \"").raw_arg(command).raw_arg("\"");
        cmd
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut cmd = crate::process_util::command_no_window("sh");
        cmd.args(["-c", command]);
        cmd
    }
}

fn log_directory() -> PathBuf {
    crate::preferences::app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("logs")
        .join("worktree-setup")
}

fn log_path(directory: &Path, cwd: &Path) -> PathBuf {
    let name: String = cwd
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "worktree".to_string())
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%3f");
    directory.join(format!("{stamp}-{name}.log"))
}

fn tail(log: &mut std::fs::File) -> String {
    let length = log.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = log.seek(SeekFrom::Start(length.saturating_sub(TAIL_BYTES)));
    let mut bytes = Vec::new();
    let _ = log.read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.is_empty())
        .collect();
    lines[lines.len().saturating_sub(TAIL_LINES)..].join("\n")
}

pub fn run(command: &str, cwd: &Path, env_type: EnvType) -> Result<(), String> {
    run_in(command, cwd, env_type, &log_directory(), SETUP_TIMEOUT)
}

pub(crate) fn run_in(
    command: &str,
    cwd: &Path,
    env_type: EnvType,
    log_directory: &Path,
    timeout: Duration,
) -> Result<(), String> {
    std::fs::create_dir_all(log_directory)
        .map_err(|e| format!("Worktree setup could not create its log folder: {e}"))?;
    let path = log_path(log_directory, cwd);
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|e| format!("Worktree setup could not create its log: {e}"))?;

    let mut cmd = shell_command(command, env_type);
    cmd.current_dir(cwd);
    for name in GIT_ENVIRONMENT {
        cmd.env_remove(name);
    }
    tracing::info!(
        cwd = %cwd.display(),
        log = %path.display(),
        "worktree_env: running setup command"
    );
    let started = std::time::Instant::now();
    let outcome = crate::process_util::run_command_logged(cmd, "worktree setup", timeout, &log);
    let mut describe = |what: String| {
        let output = tail(&mut log);
        let output = if output.is_empty() {
            "(no output)".to_string()
        } else {
            output
        };
        format!(
            "Worktree setup command {what}: {command}\n{output}\nFull log: {}",
            path.display()
        )
    };
    match outcome {
        Ok(status) if status.success() => {
            tracing::info!(
                elapsed_ms = started.elapsed().as_millis() as u64,
                "worktree_env: setup command finished"
            );
            Ok(())
        }
        Ok(status) => Err(describe(match status.code() {
            Some(code) => format!("failed with exit code {code}"),
            None => "was terminated".to_string(),
        })),
        Err(error) => Err(describe(format!("did not finish ({error})"))),
    }
}
