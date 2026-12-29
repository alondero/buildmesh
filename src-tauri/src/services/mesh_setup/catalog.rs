use serde_json::{json, Map, Value};

use crate::models::{Mesh, MeshCommand, WorktreeEnvironment};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exposure {
    Proposable,
    Context,
    Private,
}

pub const MESH_COLUMNS: &[(&str, Exposure)] = &[
    ("id", Exposure::Context),
    ("name", Exposure::Context),
    ("path", Exposure::Context),
    ("layout", Exposure::Private),
    ("position", Exposure::Private),
    ("created_at", Exposure::Private),
    ("worktree_directory", Exposure::Proposable),
    ("build_command", Exposure::Proposable),
    ("run_command", Exposure::Proposable),
    ("model", Exposure::Context),
    ("effort", Exposure::Context),
    ("use_worktree", Exposure::Proposable),
    ("worktree_mode", Exposure::Proposable),
    ("default_provider", Exposure::Context),
    ("base_ref", Exposure::Proposable),
    ("scratchpad", Exposure::Private),
    ("sandbox", Exposure::Context),
    ("pre_spawn_pool_size", Exposure::Proposable),
    ("color", Exposure::Private),
    ("autopilot_enabled", Exposure::Private),
    ("autopilot_trigger_label", Exposure::Private),
    ("autopilot_concurrency_limit", Exposure::Private),
    ("autopilot_provider", Exposure::Private),
    ("autopilot_action_on_success", Exposure::Private),
    ("root_build_command", Exposure::Proposable),
    ("root_run_command", Exposure::Proposable),
    ("autopilot_mode", Exposure::Private),
    ("loop_initial_prompt", Exposure::Private),
    ("loop_suffix_prompt", Exposure::Private),
    ("loop_max_iterations", Exposure::Private),
    ("loop_interval_seconds", Exposure::Private),
    ("loop_consecutive_failures", Exposure::Private),
    ("circuit_run_capacity", Exposure::Proposable),
    ("custom_commands", Exposure::Proposable),
    ("worktree_environment", Exposure::Proposable),
    ("setup_proposal", Exposure::Private),
    ("temporary", Exposure::Private),
    ("reviewer_provider", Exposure::Context),
    ("discard_on_close", Exposure::Private),
];

pub struct SettingSpec {
    pub key: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub schema: fn() -> Value,
}

const MAX_COMMAND_LENGTH: usize = 4096;
const MAX_BASE_REF_LENGTH: usize = 200;

fn optional_command_schema() -> Value {
    json!({ "type": ["string", "null"], "maxLength": MAX_COMMAND_LENGTH, "description": "A single-line shell command, or null or an empty string to clear it." })
}

fn custom_commands_schema() -> Value {
    json!({
        "type": "array",
        "maxItems": 10,
        "items": {
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Menu label, unique within the Mesh." },
                "command": { "type": "string", "description": "A single-line shell command." }
            },
            "required": ["name", "command"],
            "additionalProperties": false
        }
    })
}

fn boolean_schema() -> Value {
    json!({ "type": "boolean" })
}

fn worktree_mode_schema() -> Value {
    json!({ "type": "string", "enum": ["branched", "detached"] })
}

fn base_ref_schema() -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": MAX_BASE_REF_LENGTH, "description": "A Git ref new worktrees start from, such as origin/main, origin/develop or HEAD." })
}

fn worktree_directory_schema() -> Value {
    json!({ "type": ["string", "null"], "description": "A path inside the Mesh folder, relative to it and without . or .. segments, or an absolute path in the same environment as the Mesh. A sibling folder needs the absolute form. null or an empty string inherits the application default." })
}

fn pool_size_schema() -> Value {
    json!({ "type": "integer", "minimum": 0, "maximum": 5 })
}

fn circuit_capacity_schema() -> Value {
    json!({ "type": "integer", "minimum": 1, "maximum": 8 })
}

fn worktree_environment_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "setup_command": { "type": ["string", "null"], "description": "A single-line command run once in each new worktree before the agent starts, for example npm ci." },
            "variables": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string" },
                        "value": { "type": "string", "description": "May use {port}, {port+1} to {port+19} and {slot}." }
                    },
                    "required": ["name", "value"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["setup_command", "variables"],
        "additionalProperties": false
    })
}

pub const SETTINGS: &[SettingSpec] = &[
    SettingSpec {
        key: "build_command",
        label: "Build command",
        description: "Runs from a node's checkout when the user chooses Build. Use the command a developer runs to compile or check the project.",
        schema: optional_command_schema,
    },
    SettingSpec {
        key: "run_command",
        label: "Run command",
        description: "Runs from a node's checkout when the user chooses Run, usually the dev server or the app. A worktree node receives its own ports through the worktree environment variables.",
        schema: optional_command_schema,
    },
    SettingSpec {
        key: "root_build_command",
        label: "Root build command",
        description: "Replaces the build command when it runs at the Mesh root, for example from the sidebar. Leave it empty to use the build command.",
        schema: optional_command_schema,
    },
    SettingSpec {
        key: "root_run_command",
        label: "Root run command",
        description: "Replaces the run command at the Mesh root. Leave it empty to use the run command.",
        schema: optional_command_schema,
    },
    SettingSpec {
        key: "custom_commands",
        label: "Custom commands",
        description: "Up to ten named one-line commands in the Mesh menu, each opened in a terminal at the Mesh root: tests, lint, database reset, code generation. The list replaces the current one, so include any existing commands to keep.",
        schema: custom_commands_schema,
    },
    SettingSpec {
        key: "use_worktree",
        label: "Use worktrees",
        description: "Whether new agents get their own Git worktree. Recommended for Git repositories so agents work in parallel without touching each other's files.",
        schema: boolean_schema,
    },
    SettingSpec {
        key: "worktree_mode",
        label: "Worktree mode",
        description: "branched gives each worktree its own branch (the default, needed for pull requests); detached checks out a detached HEAD.",
        schema: worktree_mode_schema,
    },
    SettingSpec {
        key: "base_ref",
        label: "Starting point",
        description: "The ref new worktrees are cut from. origin/main by default; use the repository's real default branch, such as origin/master or origin/develop. HEAD starts from the Mesh folder's current commit.",
        schema: base_ref_schema,
    },
    SettingSpec {
        key: "worktree_directory",
        label: "Worktree directory",
        description: "Where new worktrees are created. Empty inherits the application default, .worktrees under the Mesh folder. Choose a sibling folder outside the repository when tooling such as an IDE, file watcher or test runner would otherwise scan nested worktrees.",
        schema: worktree_directory_schema,
    },
    SettingSpec {
        key: "pre_spawn_pool_size",
        label: "Pre-spawn worktrees",
        description: "How many worktrees Buildmesh keeps ready, with the setup command already run, so a new agent starts at once. 0 turns it off; 1 to 5 costs one checkout of disk each.",
        schema: pool_size_schema,
    },
    SettingSpec {
        key: "circuit_run_capacity",
        label: "Circuit run capacity",
        description: "How many Circuit runs may be active in this Mesh at once. Lower it when builds or tests are heavy for this machine.",
        schema: circuit_capacity_schema,
    },
    SettingSpec {
        key: "worktree_environment",
        label: "Worktree environment",
        description: "A setup command run once in each new worktree (install dependencies, initialise submodules, copy example env files) and variables given to each worktree node's agent, Build, Run and terminals. Each worktree node owns 20 ports: {port} is the first, {port+1} to {port+19} the rest, and {slot} is a small number unique to the node. BUILDMESH_WORKTREE_PORT and BUILDMESH_WORKTREE_SLOT are always set.",
        schema: worktree_environment_schema,
    },
];

pub fn spec(key: &str) -> Option<&'static SettingSpec> {
    SETTINGS.iter().find(|spec| spec.key == key)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SetupChange {
    BuildCommand(Option<String>),
    RunCommand(Option<String>),
    RootBuildCommand(Option<String>),
    RootRunCommand(Option<String>),
    CustomCommands(Vec<MeshCommand>),
    UseWorktree(bool),
    WorktreeMode(String),
    BaseRef(String),
    WorktreeDirectory(Option<String>),
    PreSpawnPoolSize(i32),
    CircuitRunCapacity(i32),
    WorktreeEnvironment(WorktreeEnvironment),
}

impl SetupChange {
    pub fn key(&self) -> &'static str {
        match self {
            SetupChange::BuildCommand(_) => "build_command",
            SetupChange::RunCommand(_) => "run_command",
            SetupChange::RootBuildCommand(_) => "root_build_command",
            SetupChange::RootRunCommand(_) => "root_run_command",
            SetupChange::CustomCommands(_) => "custom_commands",
            SetupChange::UseWorktree(_) => "use_worktree",
            SetupChange::WorktreeMode(_) => "worktree_mode",
            SetupChange::BaseRef(_) => "base_ref",
            SetupChange::WorktreeDirectory(_) => "worktree_directory",
            SetupChange::PreSpawnPoolSize(_) => "pre_spawn_pool_size",
            SetupChange::CircuitRunCapacity(_) => "circuit_run_capacity",
            SetupChange::WorktreeEnvironment(_) => "worktree_environment",
        }
    }

    pub fn value(&self) -> Value {
        match self {
            SetupChange::BuildCommand(value)
            | SetupChange::RunCommand(value)
            | SetupChange::RootBuildCommand(value)
            | SetupChange::RootRunCommand(value)
            | SetupChange::WorktreeDirectory(value) => json!(value),
            SetupChange::CustomCommands(commands) => json!(commands),
            SetupChange::UseWorktree(value) => json!(value),
            SetupChange::WorktreeMode(value) | SetupChange::BaseRef(value) => json!(value),
            SetupChange::PreSpawnPoolSize(value) | SetupChange::CircuitRunCapacity(value) => {
                json!(value)
            }
            SetupChange::WorktreeEnvironment(environment) => json!(environment),
        }
    }
}

fn optional_command(key: &str, value: &Value) -> Result<Option<String>, String> {
    let text = match value {
        Value::Null => return Ok(None),
        Value::String(text) => text.trim(),
        _ => return Err(format!("{key} must be a string or null")),
    };
    if text.is_empty() {
        return Ok(None);
    }
    if text.contains('\n') || text.contains('\r') {
        return Err(format!("{key} must be a single line"));
    }
    if text.len() > MAX_COMMAND_LENGTH {
        return Err(format!(
            "{key} is limited to {MAX_COMMAND_LENGTH} characters"
        ));
    }
    Ok(Some(text.to_string()))
}

fn integer_in(
    key: &str,
    value: &Value,
    range: std::ops::RangeInclusive<i32>,
) -> Result<i32, String> {
    let number = value
        .as_i64()
        .ok_or_else(|| format!("{key} must be an integer"))?;
    i32::try_from(number)
        .ok()
        .filter(|number| range.contains(number))
        .ok_or_else(|| {
            format!(
                "{key} must be between {} and {}",
                range.start(),
                range.end()
            )
        })
}

fn reject_control_characters(key: &str, value: &Value) -> Result<(), String> {
    match value {
        Value::String(text) => crate::control_chars::reject(key, text, &[]),
        Value::Array(items) => items
            .iter()
            .try_for_each(|item| reject_control_characters(key, item)),
        Value::Object(fields) => fields
            .values()
            .try_for_each(|field| reject_control_characters(key, field)),
        _ => Ok(()),
    }
}

pub fn parse(mesh: &Mesh, key: &str, value: &Value) -> Result<SetupChange, String> {
    reject_control_characters(key, value)?;
    match key {
        "build_command" => optional_command(key, value).map(SetupChange::BuildCommand),
        "run_command" => optional_command(key, value).map(SetupChange::RunCommand),
        "root_build_command" => optional_command(key, value).map(SetupChange::RootBuildCommand),
        "root_run_command" => optional_command(key, value).map(SetupChange::RootRunCommand),
        "custom_commands" => {
            let commands: Vec<MeshCommand> =
                serde_json::from_value(value.clone()).map_err(|_| {
                    "custom_commands must be a list of {name, command} objects".to_string()
                })?;
            crate::models::validate_mesh_custom_commands(&commands).map(SetupChange::CustomCommands)
        }
        "use_worktree" => value
            .as_bool()
            .map(SetupChange::UseWorktree)
            .ok_or_else(|| "use_worktree must be true or false".to_string()),
        "worktree_mode" => match value.as_str() {
            Some(mode @ ("branched" | "detached")) => Ok(SetupChange::WorktreeMode(mode.into())),
            _ => Err("worktree_mode must be \"branched\" or \"detached\"".to_string()),
        },
        "base_ref" => {
            let text = value
                .as_str()
                .map(str::trim)
                .ok_or_else(|| "base_ref must be a string".to_string())?;
            if text.is_empty()
                || text.len() > MAX_BASE_REF_LENGTH
                || text.chars().any(|c| c.is_whitespace() || c.is_control())
                || text.starts_with('-')
            {
                return Err(
                    "base_ref must be a Git ref without spaces, such as origin/main or HEAD"
                        .to_string(),
                );
            }
            Ok(SetupChange::BaseRef(
                crate::commands::mesh_properties::resolve_base_ref(text),
            ))
        }
        "worktree_directory" => {
            let raw = match value {
                Value::Null => None,
                Value::String(text) => Some(text.as_str()),
                _ => return Err("worktree_directory must be a string or null".to_string()),
            };
            crate::env::validate_worktree_directory(&mesh.path, raw)
                .map(SetupChange::WorktreeDirectory)
        }
        "pre_spawn_pool_size" => integer_in(
            key,
            value,
            crate::commands::mesh_properties::POOL_SIZE_RANGE,
        )
        .map(SetupChange::PreSpawnPoolSize),
        "circuit_run_capacity" => integer_in(
            key,
            value,
            crate::commands::mesh_properties::CIRCUIT_RUN_CAPACITY_RANGE,
        )
        .map(SetupChange::CircuitRunCapacity),
        "worktree_environment" => {
            let environment: WorktreeEnvironment =
                serde_json::from_value(value.clone()).map_err(|_| {
                    "worktree_environment must be {setup_command, variables: [{name, value}]}"
                        .to_string()
                })?;
            crate::services::worktree_env::validate(&environment)
                .map(SetupChange::WorktreeEnvironment)
        }
        other => match MESH_COLUMNS.iter().find(|(column, _)| *column == other) {
            Some(_) => Err(format!(
                "{other} is not a setting the setup agent can propose; the user chooses it"
            )),
            None => Err(format!("Unknown setting: {other}")),
        },
    }
}

pub fn current_values(mesh: &Mesh, environment: &WorktreeEnvironment) -> Map<String, Value> {
    let mut values = Map::new();
    values.insert("build_command".into(), json!(mesh.build_command));
    values.insert("run_command".into(), json!(mesh.run_command));
    values.insert("root_build_command".into(), json!(mesh.root_build_command));
    values.insert("root_run_command".into(), json!(mesh.root_run_command));
    values.insert("custom_commands".into(), json!(mesh.custom_commands));
    values.insert("use_worktree".into(), json!(mesh.use_worktree));
    values.insert(
        "worktree_mode".into(),
        json!(mesh
            .worktree_mode
            .clone()
            .unwrap_or_else(|| crate::agent::spawn::DEFAULT_WORKTREE_MODE.to_string())),
    );
    values.insert("base_ref".into(), json!(mesh.base_ref));
    values.insert("worktree_directory".into(), json!(mesh.worktree_directory));
    values.insert(
        "pre_spawn_pool_size".into(),
        json!(mesh.pre_spawn_pool_size),
    );
    values.insert(
        "circuit_run_capacity".into(),
        json!(mesh.circuit_run_capacity),
    );
    values.insert("worktree_environment".into(), json!(environment));
    values
}
