use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::agent::provider::{AgentProvider, Platform};
use crate::models::EnvType;

const REPORT_TTL: Duration = Duration::from_secs(60);
const FAILURE_TTL: Duration = Duration::from_secs(15);
const PROBE_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_COMMANDS: usize = 500;
const MAX_DESCRIPTION_CHARS: usize = 240;
const MAX_HEADER_BYTES: u64 = 16 * 1024;
const MAX_ANSWER_BYTES: u64 = 8 * 1024 * 1024;
const MAX_CACHED_FOLDERS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "HarnessCommandKind.ts")]
pub enum HarnessCommandKind {
    Command,
    Skill,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "HarnessCommandOrigin.ts")]
pub enum HarnessCommandOrigin {
    Project,
    Personal,
    BuiltIn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "HarnessCommand.ts")]
pub struct HarnessCommand {
    pub name: String,
    pub insert: String,
    pub description: Option<String>,
    pub arguments: Option<String>,
    pub aliases: Vec<String>,
    pub kind: HarnessCommandKind,
    pub origin: HarnessCommandOrigin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "HarnessCommands.ts")]
pub struct HarnessCommands {
    pub commands: Vec<HarnessCommand>,
    pub reported: bool,
    pub menu_keys: String,
}

pub struct CommandProbe {
    pub args: Vec<String>,
    pub stdin: &'static str,
    pub login_home_env: Option<&'static str>,
    pub env_remove: &'static [&'static str],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandFolder {
    ProjectSkills(&'static str),
    ProjectCommands(&'static str),
    HomeSkills(&'static str),
    HomeCommands(&'static str),
    LoginSkills {
        default_home: &'static str,
        folder: &'static str,
    },
}

pub struct CommandTarget<'a> {
    pub folder: &'a Path,
    pub executable: Option<&'a Path>,
    pub runtime: EnvType,
    pub wsl_distro: Option<&'a str>,
    pub login_home: Option<&'a str>,
    pub may_run_harness: bool,
}

struct CacheEntry {
    checked: Instant,
    found: HarnessCommands,
}

type CacheSlot = Arc<Mutex<Option<CacheEntry>>>;

#[derive(Default)]
struct CommandCache {
    slots: Mutex<HashMap<String, (Instant, CacheSlot)>>,
}

impl CommandCache {
    fn slot(&self, key: String, now: Instant) -> CacheSlot {
        let mut slots = self.slots.lock().unwrap_or_else(|held| held.into_inner());
        if slots.len() >= MAX_CACHED_FOLDERS && !slots.contains_key(&key) {
            let oldest = slots
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                slots.remove(&oldest);
            }
        }
        let (used, slot) = slots
            .entry(key)
            .or_insert_with(|| (now, CacheSlot::default()));
        *used = now;
        Arc::clone(slot)
    }

    fn get_or_look(
        &self,
        key: String,
        now: impl Fn() -> Instant,
        look: impl FnOnce() -> HarnessCommands,
    ) -> HarnessCommands {
        let slot = self.slot(key, now());
        let mut entry = slot.lock().unwrap_or_else(|held| held.into_inner());
        if let Some(held) = entry.as_ref() {
            let fresh_for = if held.found.reported {
                REPORT_TTL
            } else {
                FAILURE_TTL
            };
            if now().saturating_duration_since(held.checked) < fresh_for {
                return held.found.clone();
            }
        }
        let found = look();
        *entry = Some(CacheEntry {
            checked: now(),
            found: found.clone(),
        });
        found
    }
}

static CACHE: LazyLock<CommandCache> = LazyLock::new(CommandCache::default);

pub fn discover(
    adapter: &'static dyn AgentProvider,
    target: &CommandTarget<'_>,
) -> HarnessCommands {
    let key = format!(
        "{}\n{}\n{}\n{}\n{}\n{}\n{}",
        adapter.id(),
        target.runtime,
        target.wsl_distro.unwrap_or_default(),
        target
            .executable
            .map(|path| path.to_string_lossy())
            .unwrap_or_default(),
        target.login_home.unwrap_or_default(),
        target.may_run_harness,
        target.folder.display(),
    );
    CACHE.get_or_look(key, Instant::now, || look(adapter, target))
}

fn look(adapter: &'static dyn AgentProvider, target: &CommandTarget<'_>) -> HarnessCommands {
    let reported = adapter
        .command_probe()
        .filter(|_| target.may_run_harness)
        .and_then(|probe| {
            ask(adapter, target, probe)
                .inspect_err(|error| {
                    tracing::warn!("{} did not list its commands: {error}", adapter.id())
                })
                .ok()
        });
    let is_reported = reported.is_some();
    let commands = reported.unwrap_or_else(|| {
        let home = home_for(target.runtime, target.wsl_distro);
        in_folders(
            adapter,
            target.folder,
            home.as_deref(),
            target.login_home.map(Path::new),
        )
    });
    HarnessCommands {
        commands: tidy(commands),
        reported: is_reported,
        menu_keys: adapter.command_menu_keys().to_string(),
    }
}

fn home_for(runtime: EnvType, distro: Option<&str>) -> Option<PathBuf> {
    match runtime {
        EnvType::WindowsInterop => crate::env::windows_cli_home(""),
        EnvType::Wsl => crate::env::wsl_home_on_host(distro),
        EnvType::Windows => std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from),
    }
}

fn ask(
    adapter: &'static dyn AgentProvider,
    target: &CommandTarget<'_>,
    probe: CommandProbe,
) -> Result<Vec<HarnessCommand>, String> {
    let mut recipe = adapter.spawn_recipe(Platform::for_runtime(target.runtime), target.runtime);
    recipe.base_args = probe.args;
    recipe.trailing_args = Vec::new();
    let executable = target.executable.map(Path::to_path_buf).or_else(|| {
        (target.runtime == crate::agent::model_catalog::host_env_type())
            .then(|| crate::agent::detection::resolve_spawn_binary(recipe.binary))
            .flatten()
    });
    let mut command = crate::agent::spawn_environment::background_command_for_runtime(
        &recipe,
        executable.as_deref(),
        target.runtime,
        target.wsl_distro,
    )?;
    if opens_elsewhere(target.runtime, executable.as_deref(), target.folder) {
        return Err("it would not open in this folder".into());
    }
    command.current_dir(target.folder);
    if let (Some(variable), Some(home)) = (probe.login_home_env, target.login_home) {
        command.env(variable, home);
    }
    for key in probe.env_remove {
        command.env_remove(key);
    }
    for key in [
        "FORCE_COLOR",
        "BUILDMESH_SESSION_ID",
        "BUILDMESH_PORT",
        "BUILDMESH_HOOK_TOKEN",
        "BUILDMESH_HARNESS",
    ] {
        command.env_remove(key);
    }
    command.env("NO_COLOR", "1");
    converse(command, probe.stdin, PROBE_TIMEOUT, |line| {
        adapter.parse_command_report(line)
    })
}

fn opens_elsewhere(runtime: EnvType, executable: Option<&Path>, folder: &Path) -> bool {
    match runtime {
        EnvType::Wsl => false,
        EnvType::WindowsInterop => true,
        EnvType::Windows => executable.is_some_and(|executable| {
            crate::agent::spawn_environment::needs_unc_pushd(
                &executable.to_string_lossy(),
                &folder.to_string_lossy(),
            )
        }),
    }
}

fn converse<T>(
    mut command: Command,
    input: &'static str,
    timeout: Duration,
    mut answer: impl FnMut(&str) -> Option<Result<T, String>>,
) -> Result<T, String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start: {error}"))?;
    let guard = crate::agent::background::BackgroundProcessGuard::new(child.id());
    let mut stdin = child.stdin.take().ok_or("its input is not open")?;
    let stdout = child.stdout.take().ok_or("its output is not open")?;
    let (lines, received) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout.take(MAX_ANSWER_BYTES)).lines() {
            let Ok(line) = line else { break };
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    let (release, held) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        if stdin.write_all(input.as_bytes()).is_ok() && stdin.flush().is_ok() {
            let _ = held.recv_timeout(timeout);
        }
    });
    let deadline = Instant::now() + timeout;
    let result = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match received.recv_timeout(left) {
            Ok(line) => {
                if let Some(answered) = answer(&line) {
                    break answered;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                break Err(format!("no answer after {}s", timeout.as_secs()))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                break Err("it exited without an answer".to_string())
            }
        }
    };
    drop(release);
    guard.terminate();
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn in_folders(
    adapter: &'static dyn AgentProvider,
    folder: &Path,
    home: Option<&Path>,
    login_home: Option<&Path>,
) -> Vec<HarnessCommand> {
    let projects = project_folders(folder);
    let mut found = Vec::new();
    for place in adapter.command_folders() {
        use HarnessCommandKind::{Command, Skill};
        use HarnessCommandOrigin::{Personal, Project};
        let in_projects = |path: &str| projects.iter().map(|base| base.join(path)).collect();
        let in_home = |path: &str| home.iter().map(|base| base.join(path)).collect();
        let (folders, kind, origin): (Vec<PathBuf>, _, _) = match *place {
            CommandFolder::ProjectSkills(path) => (in_projects(path), Skill, Project),
            CommandFolder::ProjectCommands(path) => (in_projects(path), Command, Project),
            CommandFolder::HomeSkills(path) => (in_home(path), Skill, Personal),
            CommandFolder::HomeCommands(path) => (in_home(path), Command, Personal),
            CommandFolder::LoginSkills {
                default_home,
                folder,
            } => (
                login_home
                    .map(Path::to_path_buf)
                    .or_else(|| home.map(|base| base.join(default_home)))
                    .iter()
                    .map(|login| login.join(folder))
                    .collect(),
                Skill,
                Personal,
            ),
        };
        for folder in folders {
            found.extend(
                described_files(&folder, kind)
                    .into_iter()
                    .filter_map(|(name, file)| describe(adapter, name, &file, kind, origin)),
            );
        }
    }
    found
}

fn project_folders(folder: &Path) -> Vec<PathBuf> {
    let mut folders = Vec::new();
    for ancestor in folder.ancestors() {
        folders.push(ancestor.to_path_buf());
        if ancestor.join(".git").exists() {
            return folders;
        }
    }
    vec![folder.to_path_buf()]
}

fn described_files(folder: &Path, kind: HarnessCommandKind) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            match kind {
                HarnessCommandKind::Skill => {
                    let file = path.join("SKILL.md");
                    let name = path.file_name()?.to_str()?.to_string();
                    file.is_file().then_some((name, file))
                }
                HarnessCommandKind::Command => {
                    let name = path.file_stem()?.to_str()?.to_string();
                    (path.extension()? == "md" && path.is_file()).then_some((name, path))
                }
            }
        })
        .take(MAX_COMMANDS)
        .collect()
}

fn describe(
    adapter: &'static dyn AgentProvider,
    file_name: String,
    file: &Path,
    kind: HarnessCommandKind,
    origin: HarnessCommandOrigin,
) -> Option<HarnessCommand> {
    let mut text = Vec::new();
    std::fs::File::open(file)
        .ok()?
        .take(MAX_HEADER_BYTES)
        .read_to_end(&mut text)
        .ok()?;
    let header = header_fields(&String::from_utf8_lossy(&text));
    if header.get("user-invocable").map(String::as_str) == Some("false") {
        return None;
    }
    let name = match kind {
        HarnessCommandKind::Skill => header.get("name").cloned().unwrap_or(file_name),
        HarnessCommandKind::Command => file_name,
    };
    Some(HarnessCommand {
        insert: adapter.command_text(&name, kind),
        name,
        description: header.get("description").cloned(),
        arguments: header.get("argument-hint").cloned(),
        aliases: Vec::new(),
        kind,
        origin,
    })
}

fn header_fields(text: &str) -> HashMap<String, String> {
    let mut fields: HashMap<String, String> = HashMap::new();
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return fields;
    }
    let mut open: Option<String> = None;
    for line in lines {
        if line.trim_end() == "---" {
            break;
        }
        if line.starts_with([' ', '\t']) {
            if let Some(value) = open.as_ref().and_then(|key| fields.get_mut(key)) {
                if !value.is_empty() {
                    value.push(' ');
                }
                value.push_str(line.trim());
            }
            continue;
        }
        open = None;
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        let block = value.trim_end_matches(['-', '+']);
        let value = if block == ">" || block == "|" {
            ""
        } else {
            value
        };
        fields.insert(key.trim().to_string(), value.to_string());
        open = Some(key.trim().to_string());
    }
    for value in fields.values_mut() {
        for quote in ['"', '\''] {
            if let Some(inner) = value
                .strip_prefix(quote)
                .and_then(|rest| rest.strip_suffix(quote))
            {
                *value = inner.to_string();
                break;
            }
        }
    }
    fields.retain(|_, value| !value.is_empty());
    fields
}

fn tidy(commands: Vec<HarnessCommand>) -> Vec<HarnessCommand> {
    let mut seen = HashSet::new();
    let mut kept: Vec<HarnessCommand> = commands
        .into_iter()
        .filter(|command| {
            !command.name.is_empty()
                && !command
                    .insert
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control())
                && seen.insert(command.insert.clone())
        })
        .map(|command| HarnessCommand {
            description: command.description.and_then(one_line),
            arguments: command.arguments.and_then(one_line),
            ..command
        })
        .collect();
    kept.sort_by_key(|command| command.origin);
    kept.truncate(MAX_COMMANDS);
    kept
}

fn one_line(text: String) -> Option<String> {
    let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let words: String = words.chars().filter(|c| !c.is_control()).collect();
    if words.is_empty() {
        return None;
    }
    if words.chars().count() <= MAX_DESCRIPTION_CHARS {
        return Some(words);
    }
    let cut: String = words.chars().take(MAX_DESCRIPTION_CHARS - 1).collect();
    Some(format!("{}…", cut.trim_end()))
}

#[cfg(test)]
#[path = "command_catalog_tests.rs"]
mod tests;
