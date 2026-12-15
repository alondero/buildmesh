pub(crate) mod detect;
pub(crate) mod ports;
pub(crate) mod setup;

use crate::models::{EnvType, ResolvedWorktreeVariable, WorktreeEnvironment, WorktreeVariable};
use portable_pty::CommandBuilder;

pub const PORT_RANGE_START: u16 = 21_000;
pub const PORT_BLOCK_SIZE: u16 = 20;
pub const SLOT_COUNT: u16 = 400;
pub const SLOT_VARIABLE: &str = "BUILDMESH_WORKTREE_SLOT";
pub const PORT_VARIABLE: &str = "BUILDMESH_WORKTREE_PORT";

const RESERVED_PREFIX: &str = "BUILDMESH_";
const MAX_VARIABLES: usize = 32;
const MAX_TEXT_LENGTH: usize = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct WorktreeSlot(u16);

impl WorktreeSlot {
    pub fn new(number: u16) -> Option<Self> {
        (1..=SLOT_COUNT).contains(&number).then_some(Self(number))
    }

    pub fn number(self) -> u16 {
        self.0
    }

    pub fn first_port(self) -> u16 {
        PORT_RANGE_START + (self.0 - 1) * PORT_BLOCK_SIZE
    }

    pub fn ports(self) -> std::ops::Range<u16> {
        self.first_port()..self.first_port() + PORT_BLOCK_SIZE
    }
}

enum Token {
    Port(u16),
    Slot,
}

fn parse_token(body: &str) -> Option<Result<Token, String>> {
    let body = body.trim();
    if body == "slot" {
        return Some(Ok(Token::Slot));
    }
    let rest = body.strip_prefix("port")?;
    let rest = rest.trim();
    if rest.is_empty() {
        return Some(Ok(Token::Port(0)));
    }
    let Some(offset) = rest.strip_prefix('+') else {
        return rest
            .starts_with(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .then(|| {
                Err(format!(
                    "{{{body}}} is not a port placeholder; use {{port}} or {{port+N}}"
                ))
            });
    };
    Some(match offset.trim().parse::<u16>() {
        Ok(offset) if offset < PORT_BLOCK_SIZE => Ok(Token::Port(offset)),
        _ => Err(format!(
            "{{{body}}} is outside the port block; use {{port}} to {{port+{}}}",
            PORT_BLOCK_SIZE - 1
        )),
    })
}

fn render(template: &str, slot: Option<WorktreeSlot>) -> Result<String, String> {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            out.push_str(&rest[open..]);
            return Ok(out);
        };
        match parse_token(&after[..close]) {
            Some(Ok(token)) => {
                if let Some(slot) = slot {
                    match token {
                        Token::Port(offset) => {
                            out.push_str(&(slot.first_port() + offset).to_string())
                        }
                        Token::Slot => out.push_str(&slot.number().to_string()),
                    }
                }
                rest = &after[close + 1..];
            }
            Some(Err(message)) => return Err(message),
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    Ok(out)
}

pub fn resolve_value(template: &str, slot: WorktreeSlot) -> String {
    render(template, Some(slot)).unwrap_or_else(|_| template.to_string())
}

fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn single_line(what: &str, text: &str) -> Result<(), String> {
    if text.contains('\n') || text.contains('\r') {
        return Err(format!("{what} must be a single line"));
    }
    if text.len() > MAX_TEXT_LENGTH {
        return Err(format!("{what} is limited to {MAX_TEXT_LENGTH} characters"));
    }
    Ok(())
}

pub fn validate(environment: &WorktreeEnvironment) -> Result<WorktreeEnvironment, String> {
    let setup_command = environment
        .setup_command
        .as_deref()
        .map(str::trim)
        .filter(|command| !command.is_empty())
        .map(str::to_string);
    if let Some(command) = &setup_command {
        single_line("The setup command", command)?;
    }
    if environment.variables.len() > MAX_VARIABLES {
        return Err(format!(
            "Worktree variables are limited to {MAX_VARIABLES} per mesh"
        ));
    }
    let mut seen = std::collections::HashSet::new();
    let mut variables = Vec::with_capacity(environment.variables.len());
    for variable in &environment.variables {
        let name = variable.name.trim().to_string();
        let value = variable.value.trim().to_string();
        if !valid_name(&name) {
            return Err(format!(
                "\"{name}\" is not a variable name; use letters, digits and underscores, not starting with a digit"
            ));
        }
        if name.to_ascii_uppercase().starts_with(RESERVED_PREFIX) {
            return Err(format!(
                "{name} is reserved; names starting with {RESERVED_PREFIX} belong to Buildmesh"
            ));
        }
        if !seen.insert(name.to_ascii_uppercase()) {
            return Err(format!("Variable names must be unique: {name}"));
        }
        single_line(&format!("The value of {name}"), &value)?;
        render(&value, None).map_err(|message| format!("{name}: {message}"))?;
        variables.push(WorktreeVariable { name, value });
    }
    Ok(WorktreeEnvironment {
        setup_command,
        variables,
    })
}

pub fn node_variables(
    environment: &WorktreeEnvironment,
    slot: WorktreeSlot,
) -> Vec<ResolvedWorktreeVariable> {
    let built_in = |name: &str, value: String| ResolvedWorktreeVariable {
        name: name.to_string(),
        value,
        built_in: true,
    };
    let mut resolved = vec![
        built_in(SLOT_VARIABLE, slot.number().to_string()),
        built_in(PORT_VARIABLE, slot.first_port().to_string()),
    ];
    resolved.extend(
        environment
            .variables
            .iter()
            .map(|variable| ResolvedWorktreeVariable {
                name: variable.name.clone(),
                value: resolve_value(&variable.value, slot),
                built_in: false,
            }),
    );
    resolved
}

pub fn apply_to_command(
    cmd: &mut CommandBuilder,
    env_type: EnvType,
    variables: &[ResolvedWorktreeVariable],
) {
    let mut added: Vec<&str> = Vec::new();
    for variable in variables {
        if !variable.built_in && cmd.get_env(&variable.name).is_some() {
            continue;
        }
        cmd.env(&variable.name, &variable.value);
        added.push(&variable.name);
    }
    if added.is_empty() || !matches!(env_type, EnvType::Wsl | EnvType::WindowsInterop) {
        return;
    }
    let direction = if env_type == EnvType::WindowsInterop {
        "/w"
    } else {
        "/u"
    };
    let mut wslenv = cmd
        .get_env("WSLENV")
        .map(|value| value.to_string_lossy().into_owned())
        .or_else(|| std::env::var("WSLENV").ok())
        .unwrap_or_default();
    for name in added {
        crate::agent::spawn_environment::append_to_wslenv(&mut wslenv, name, direction);
    }
    cmd.env("WSLENV", wslenv);
}

pub fn environment_for_mesh(mesh_id: i64) -> WorktreeEnvironment {
    match crate::db::worktree_env::mesh_worktree_environment(mesh_id) {
        Ok(environment) => environment,
        Err(error) => {
            tracing::warn!(
                mesh_id,
                "worktree_env: stored settings are unreadable, using none: {error}"
            );
            WorktreeEnvironment::default()
        }
    }
}

pub fn variables_for_node(node: &crate::models::AgentNode) -> Vec<ResolvedWorktreeVariable> {
    if crate::env::worktree_segment(node).is_none() || !crate::db::is_initialized() {
        return Vec::new();
    }
    match ports::ensure_slot(node.id) {
        Ok(slot) => node_variables(&environment_for_mesh(node.mesh_id), slot),
        Err(error) => {
            tracing::warn!(
                node_id = node.id,
                "worktree_env: no port block for this node, starting without worktree variables: {error}"
            );
            Vec::new()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeOrigin {
    Existing,
    Created,
    Adopted { setup_fingerprint: Option<String> },
}

pub fn setup_is_due(command: &str, origin: &WorktreeOrigin, pending: bool) -> bool {
    match origin {
        WorktreeOrigin::Created => true,
        WorktreeOrigin::Adopted { setup_fingerprint } => {
            pending || setup_fingerprint.as_deref() != Some(setup::fingerprint(command).as_str())
        }
        WorktreeOrigin::Existing => pending,
    }
}

pub fn prepare_node(
    node: &crate::models::AgentNode,
    working_directory: &crate::env::ResolvedPath,
    origin: &WorktreeOrigin,
) -> Result<Vec<ResolvedWorktreeVariable>, String> {
    if crate::env::worktree_segment(node).is_none() || !crate::db::is_initialized() {
        return Ok(Vec::new());
    }
    let environment = environment_for_mesh(node.mesh_id);
    let pending = crate::db::worktree_env::setup_pending(node.id).map_err(|e| e.to_string())?;
    let record = |pending: bool| {
        crate::db::worktree_env::set_setup_pending(node.id, pending).map_err(|e| e.to_string())
    };
    match environment.setup_command.as_deref() {
        Some(command) if setup_is_due(command, origin, pending) => {
            record(true)?;
            setup::run(
                command,
                std::path::Path::new(&working_directory.host_path),
                working_directory.env_type,
            )?;
            record(false)?;
        }
        None if pending => record(false)?,
        _ => {}
    }
    Ok(variables_for_node(node))
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
