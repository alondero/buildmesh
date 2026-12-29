use std::path::Path;
use std::process::{Command, Output};
use std::time::Duration;

use crate::agent::provider::{claude_direct_recipe, Platform};
use crate::models::EnvType;
use crate::process_util::{run_command_reporting_start, CommandFailure};

const SEND_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_MESSAGE_CHARS: usize = 6_000;
const MAX_REASON_CHARS: usize = 400;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Delivery {
    Sent,
    Refused(String),
    Unknown(String),
}

#[derive(serde::Deserialize)]
struct Reply {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
}

fn prepare_message(message: &str, single_line: bool) -> String {
    let message = message.trim();
    let mut text = if single_line {
        message.split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        message.to_string()
    };
    if let Some((end, _)) = text.char_indices().nth(MAX_MESSAGE_CHARS) {
        text.truncate(end);
        text.push_str(" [shortened by Buildmesh]");
    }
    text
}

fn is_command_shim(executable: Option<&Path>) -> bool {
    executable
        .and_then(Path::extension)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

fn send_args(session_id: &str, message: &str) -> Vec<String> {
    [
        "--print",
        "--cloud",
        session_id,
        "--output-format",
        "json",
        "--",
        message,
    ]
    .map(str::to_owned)
    .to_vec()
}

fn build_command(mesh_path: &str, session_id: &str, message: &str) -> Result<Command, String> {
    let prefs = crate::preferences::ambient_store()?.load()?;
    let harness =
        crate::preferences::launch_configurations::resolve(&prefs, "claude", &Default::default())?
            .harness;
    let host = crate::agent::model_catalog::host_env_type();
    let env_type = harness.runtime.unwrap_or_else(|| {
        if cfg!(windows) {
            crate::env::resolve_raw_path(mesh_path).env_type
        } else {
            host
        }
    });
    let executable = match harness.executable {
        Some(path) => Some(path),
        None if env_type == host => Some(crate::session_naming::resolve_claude_binary_in(
            &crate::session_naming::ClaudeSearch::from_process_env(),
        )?),
        None => None,
    };
    let mut recipe = claude_direct_recipe(if env_type == EnvType::Wsl && cfg!(windows) {
        Platform::Linux
    } else {
        Platform::for_runtime(harness.runtime.unwrap_or(host))
    });
    let message = prepare_message(message, is_command_shim(executable.as_deref()));
    recipe.base_args = send_args(session_id, &message);
    let mut command = crate::agent::spawn_environment::background_command_for_runtime(
        &recipe,
        executable.as_deref(),
        env_type,
        harness.wsl_distro.as_deref(),
    )?;
    command.current_dir(std::env::temp_dir());
    for key in [
        "BUILDMESH_SESSION_ID",
        "BUILDMESH_PORT",
        "BUILDMESH_HOOK_TOKEN",
        "BUILDMESH_HARNESS",
    ]
    .into_iter()
    .chain(super::removed_environment())
    {
        command.env_remove(key);
    }
    Ok(command)
}

pub fn reason(text: &str) -> String {
    crate::secret_scrubber::SecretScrubber::scrub(text.trim())
        .chars()
        .take(MAX_REASON_CHARS)
        .collect()
}

const REFUSALS: &[&str] = &[
    "cloud sessions aren't available",
    "cloud sessions are disabled by your organization's policy",
    "cloud sessions need a ",
    "couldn't verify your organization's policy for cloud sessions",
    "attaching to an existing cloud session is not enabled",
    "unable to get organization uuid",
    "not logged in",
    "unknown option '--",
];

fn refused_before_sending(session_id: &str, said: &str) -> bool {
    let id = session_id.to_ascii_lowercase();
    let wrapper = format!("failed to send message to cloud session {id}: ");
    let missing = format!("session not found: {id}");
    let archived = format!("cloud session {id} is archived and cannot accept new messages");
    said.lines().any(|line| {
        let line = line.trim().replace('\u{2019}', "'").to_ascii_lowercase();
        let line = line.strip_prefix("error: ").unwrap_or(&line);
        let line = line.strip_prefix(&wrapper).unwrap_or(line);
        let line = line.strip_prefix("error: ").unwrap_or(line);
        line == missing
            || line.starts_with(&archived)
            || REFUSALS.iter().any(|known| line.starts_with(known))
    })
}

fn read_reply(session_id: &str, success: bool, stdout: &str, stderr: &str) -> Delivery {
    let reply = stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<Reply>(line.trim()).ok())
        .or_else(|| serde_json::from_str(stdout.trim()).ok());
    let said = match reply {
        Some(Reply { ok: true, .. }) => return Delivery::Sent,
        Some(Reply { error, .. }) => error.unwrap_or_default(),
        None if success => String::new(),
        None if !stderr.trim().is_empty() => stderr.to_string(),
        None => stdout.to_string(),
    };
    if refused_before_sending(session_id, &said) {
        Delivery::Refused(reason(&said))
    } else if said.trim().is_empty() {
        Delivery::Unknown("Claude exited without confirming the message".into())
    } else {
        Delivery::Unknown(reason(&said))
    }
}

fn read_output(session_id: &str, output: Result<Output, CommandFailure>) -> Delivery {
    match output {
        Ok(output) => read_reply(
            session_id,
            output.status.success(),
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        ),
        Err(failure) if failure.started => Delivery::Unknown(reason(&failure.message)),
        Err(failure) => Delivery::Refused(reason(&failure.message)),
    }
}

pub fn send(mesh_path: &str, session_id: &str, message: &str) -> Delivery {
    if !super::is_session_id(session_id) {
        return Delivery::Refused("no Claude cloud session is recorded for this run".into());
    }
    if message.trim().is_empty() {
        return Delivery::Refused("the message is empty".into());
    }
    match build_command(mesh_path, session_id, message) {
        Err(error) => Delivery::Refused(reason(&error)),
        Ok(command) => read_output(
            session_id,
            run_command_reporting_start(command, "Claude cloud message", SEND_TIMEOUT),
        ),
    }
}

#[cfg(test)]
#[path = "message_tests.rs"]
mod tests;
