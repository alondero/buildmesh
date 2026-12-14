use super::PORT_BLOCK_SIZE;
use crate::models::{
    WorktreeEnvironment, WorktreeEnvironmentSuggestion, WorktreeFinding, WorktreeFindingKind,
    WorktreeVariable,
};
use once_cell::sync::Lazy;
use regex::Regex;
use std::path::Path;

const MAX_FILE_BYTES: u64 = 256 * 1024;
const MAX_SUBFOLDERS: usize = 40;
const SKIPPED_FOLDERS: [&str; 9] = [
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "vendor",
    "venv",
    "coverage",
    "__pycache__",
];
const COMPOSE_FILES: [&str; 4] = [
    "docker-compose.yml",
    "docker-compose.yaml",
    "compose.yml",
    "compose.yaml",
];
const VITE_CONFIGS: [&str; 4] = [
    "vite.config.ts",
    "vite.config.js",
    "vite.config.mts",
    "vite.config.mjs",
];
const ENV_EXAMPLES: [&str; 4] = [".env.example", ".env.sample", ".env.template", ".env.dist"];
const DATABASE_NAME_KEYS: [&str; 5] = [
    "POSTGRES_DB",
    "MYSQL_DATABASE",
    "DB_NAME",
    "DATABASE_NAME",
    "PGDATABASE",
];

struct Installer {
    lockfile: &'static str,
    root: &'static str,
    nested: fn(&str) -> String,
}

const INSTALLERS: [Installer; 7] = [
    Installer {
        lockfile: "pnpm-lock.yaml",
        root: "pnpm install --frozen-lockfile",
        nested: |folder| format!("pnpm -C {folder} install --frozen-lockfile"),
    },
    Installer {
        lockfile: "bun.lock",
        root: "bun install --frozen-lockfile",
        nested: |folder| format!("bun install --frozen-lockfile --cwd {folder}"),
    },
    Installer {
        lockfile: "bun.lockb",
        root: "bun install --frozen-lockfile",
        nested: |folder| format!("bun install --frozen-lockfile --cwd {folder}"),
    },
    Installer {
        lockfile: "yarn.lock",
        root: "yarn install --frozen-lockfile",
        nested: |folder| format!("yarn --cwd {folder} install --frozen-lockfile"),
    },
    Installer {
        lockfile: "package-lock.json",
        root: "npm ci",
        nested: |folder| format!("npm ci --prefix {folder}"),
    },
    Installer {
        lockfile: "uv.lock",
        root: "uv sync",
        nested: |folder| format!("uv sync --project {folder}"),
    },
    Installer {
        lockfile: "poetry.lock",
        root: "poetry install",
        nested: |folder| format!("poetry -C {folder} install"),
    },
];

static CONFIG_PORT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\bport\s*[:=]\s*(\d{4,5})\b").expect("valid regex"));
static LOCAL_URL_PORT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?:localhost|127\.0\.0\.1):(\d{2,5})").expect("valid regex"));
static FLAG_PORT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?:--port[ =]|-p )(\d{2,5})\b").expect("valid regex"));
static COMPOSE_FIXED_PORT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"^\s*-\s*["']?(?:[\d.]+:)?(\d{2,5}):\d{2,5}(?:/\w+)?["']?\s*$"#)
        .expect("valid regex")
});
static COMPOSE_VARIABLE_PORT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r#"^\s*-\s*["']?(?:[\d.]+:)?\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-(\d{2,5}))?\}:\d{2,5}"#,
    )
    .expect("valid regex")
});
static ENV_LINE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$").expect("valid regex")
});
static TAURI_IDENTIFIER: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#""identifier"\s*:\s*"([^"]+)""#).expect("valid regex"));

fn read(root: &Path, relative: &str) -> Option<String> {
    let path = root.join(relative);
    let metadata = std::fs::metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

fn subfolders(root: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| !name.starts_with('.') && !SKIPPED_FOLDERS.contains(&name.as_str()))
        .collect();
    names.sort();
    names.truncate(MAX_SUBFOLDERS);
    names
}

fn valid_port(text: &str) -> Option<u16> {
    text.parse::<u16>().ok().filter(|port| *port >= 1024)
}

fn slug(name: &str) -> String {
    let slug: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        "project".to_string()
    } else {
        slug
    }
}

#[derive(Default)]
struct Detection {
    setup: Vec<String>,
    variables: Vec<WorktreeVariable>,
    findings: Vec<WorktreeFinding>,
    next_offset: u16,
}

impl Detection {
    fn finding(&mut self, kind: WorktreeFindingKind, file: &str, covered: bool, detail: String) {
        self.findings.push(WorktreeFinding {
            kind,
            file: file.replace('\\', "/"),
            detail,
            covered,
        });
    }

    fn has_variable(&self, name: &str) -> bool {
        self.variables
            .iter()
            .any(|variable| variable.name.eq_ignore_ascii_case(name))
    }

    fn port_variable(&mut self, name: &str) -> bool {
        if self.has_variable(name) {
            return true;
        }
        if self.next_offset >= PORT_BLOCK_SIZE {
            return false;
        }
        let value = if self.next_offset == 0 {
            "{port}".to_string()
        } else {
            format!("{{port+{}}}", self.next_offset)
        };
        self.next_offset += 1;
        self.variables.push(WorktreeVariable {
            name: name.to_string(),
            value,
        });
        true
    }

    fn variable(&mut self, name: &str, value: String) {
        if !self.has_variable(name) {
            self.variables.push(WorktreeVariable {
                name: name.to_string(),
                value,
            });
        }
    }

    fn dependencies(&mut self, root: &Path, folder: Option<&str>) {
        let exists = |name: &str| match folder {
            Some(folder) => root.join(folder).join(name).is_file(),
            None => root.join(name).is_file(),
        };
        if folder.is_none() && exists(".gitmodules") {
            self.setup
                .push("git submodule update --init --recursive".to_string());
            self.finding(
                WorktreeFindingKind::Dependencies,
                ".gitmodules",
                true,
                "A new worktree starts with empty submodule folders.".to_string(),
            );
        }
        let Some(installer) = INSTALLERS.iter().find(|i| exists(i.lockfile)) else {
            return;
        };
        let (file, command) = match folder {
            Some(folder) => (
                format!("{folder}/{}", installer.lockfile),
                (installer.nested)(folder),
            ),
            None => (installer.lockfile.to_string(), installer.root.to_string()),
        };
        if !self.setup.contains(&command) {
            self.setup.push(command);
        }
        self.finding(
            WorktreeFindingKind::Dependencies,
            &file,
            true,
            "A new worktree has no installed packages.".to_string(),
        );
    }

    fn fixed_port(&mut self, file: &str, port: u16, what: &str) {
        self.finding(
            WorktreeFindingKind::FixedPort,
            file,
            false,
            format!("{what} uses port {port} in every checkout."),
        );
    }

    fn config_ports(&mut self, root: &Path, file: &str, what: &str) {
        let Some(text) = read(root, file) else {
            return;
        };
        let mut seen = Vec::new();
        for line in text.lines() {
            if line.contains("process.env") || line.contains("env(") || line.contains("getenv") {
                continue;
            }
            for capture in CONFIG_PORT.captures_iter(line) {
                if let Some(port) = valid_port(&capture[1]) {
                    if !seen.contains(&port) {
                        seen.push(port);
                        self.fixed_port(file, port, what);
                    }
                }
            }
        }
    }

    fn tauri(&mut self, root: &Path, file: &str) {
        let Some(text) = read(root, file) else {
            return;
        };
        if let Some(port) = LOCAL_URL_PORT
            .captures(&text)
            .and_then(|capture| valid_port(&capture[1]))
        {
            self.fixed_port(file, port, "The Tauri development URL");
        }
        if let Some(capture) = TAURI_IDENTIFIER.captures(&text) {
            self.finding(
                WorktreeFindingKind::SharedResource,
                file,
                false,
                format!(
                    "Every checkout runs as \"{}\" and shares one app data folder.",
                    &capture[1]
                ),
            );
        }
    }

    fn package_scripts(&mut self, root: &Path, file: &str) {
        let Some(text) = read(root, file) else {
            return;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            return;
        };
        let Some(scripts) = json.get("scripts").and_then(|scripts| scripts.as_object()) else {
            return;
        };
        for (name, script) in scripts {
            let Some(script) = script.as_str() else {
                continue;
            };
            for capture in FLAG_PORT.captures_iter(script) {
                if let Some(port) = valid_port(&capture[1]) {
                    self.fixed_port(file, port, &format!("The \"{name}\" script"));
                }
            }
        }
    }

    fn compose(&mut self, root: &Path, file: &str, project: &str) {
        let Some(text) = read(root, file) else {
            return;
        };
        self.variable(
            "COMPOSE_PROJECT_NAME",
            format!("{}-{{slot}}", slug(project)),
        );
        self.finding(
            WorktreeFindingKind::SharedResource,
            file,
            true,
            "Checkouts share one Compose project, so their containers and volumes collide."
                .to_string(),
        );
        for line in text.lines() {
            if let Some(capture) = COMPOSE_VARIABLE_PORT.captures(line) {
                let name = capture[1].to_string();
                let covered = self.port_variable(&name);
                self.finding(
                    WorktreeFindingKind::FixedPort,
                    file,
                    covered,
                    format!("The published port reads {name}."),
                );
            } else if let Some(port) = COMPOSE_FIXED_PORT
                .captures(line)
                .and_then(|capture| valid_port(&capture[1]))
            {
                self.fixed_port(file, port, "A published Compose port");
            }
        }
    }

    fn env_example(&mut self, root: &Path, file: &str) {
        let Some(text) = read(root, file) else {
            return;
        };
        for line in text.lines() {
            let Some(capture) = ENV_LINE.captures(line) else {
                continue;
            };
            let name = &capture[1];
            let value = capture[2].trim_matches(|c| c == '"' || c == '\'');
            let upper = name.to_ascii_uppercase();
            if upper == "PORT" || upper.ends_with("_PORT") {
                let covered = self.port_variable(name);
                self.finding(
                    WorktreeFindingKind::FixedPort,
                    file,
                    covered,
                    format!("{name} sets a port the project reads from its environment."),
                );
            } else if DATABASE_NAME_KEYS.contains(&upper.as_str()) && !value.is_empty() {
                self.variable(name, format!("{value}_{{slot}}"));
                self.finding(
                    WorktreeFindingKind::SharedResource,
                    file,
                    true,
                    format!("{name} names one database for every checkout."),
                );
            } else if upper.ends_with("DATABASE_URL") && LOCAL_URL_PORT.is_match(value) {
                self.finding(
                    WorktreeFindingKind::SharedResource,
                    file,
                    false,
                    format!("{name} points every checkout at one local database."),
                );
            }
        }
    }

    fn folder(&mut self, root: &Path, folder: Option<&str>, project: &str) {
        let at = |name: &str| match folder {
            Some(folder) => format!("{folder}/{name}"),
            None => name.to_string(),
        };
        self.dependencies(root, folder);
        for name in VITE_CONFIGS {
            self.config_ports(root, &at(name), "The Vite dev server");
        }
        self.package_scripts(root, &at("package.json"));
        self.tauri(root, &at("tauri.conf.json"));
        for name in COMPOSE_FILES {
            self.compose(root, &at(name), project);
        }
        self.config_ports(root, &at("config.toml"), "A local service");
        for name in ENV_EXAMPLES {
            self.env_example(root, &at(name));
        }
    }
}

fn agent_prompt(findings: &[WorktreeFinding], variables: &[WorktreeVariable]) -> Option<String> {
    let uncovered: Vec<&WorktreeFinding> = findings.iter().filter(|f| !f.covered).collect();
    if uncovered.is_empty() {
        return None;
    }
    let mut prompt = String::from(
        "Several checkouts of this project run side by side as Git worktrees. \
         Make each of the following read its value from an environment variable, \
         keeping the current value as the default when the variable is unset:\n",
    );
    for finding in uncovered {
        prompt.push_str(&format!("- {}: {}\n", finding.file, finding.detail));
    }
    prompt.push_str(&format!(
        "\nEach worktree's processes receive {} (the first of {} consecutive free ports) and {} (a small number unique to the worktree).",
        super::PORT_VARIABLE,
        PORT_BLOCK_SIZE,
        super::SLOT_VARIABLE
    ));
    if !variables.is_empty() {
        let names: Vec<&str> = variables.iter().map(|v| v.name.as_str()).collect();
        prompt.push_str(&format!(
            " These variables are also set per worktree: {}.",
            names.join(", ")
        ));
    }
    prompt.push_str(
        " Prefer a dedicated variable for each port and name the variables you introduce so they can be added to the Mesh's worktree variables. Do not change behaviour when none of the variables are set.",
    );
    Some(prompt)
}

pub fn detect(root: &Path) -> WorktreeEnvironmentSuggestion {
    let project = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut detection = Detection::default();
    detection.folder(root, None, &project);
    for folder in subfolders(root) {
        detection.folder(root, Some(&folder), &project);
    }
    let agent_prompt = agent_prompt(&detection.findings, &detection.variables);
    WorktreeEnvironmentSuggestion {
        environment: WorktreeEnvironment {
            setup_command: (!detection.setup.is_empty()).then(|| detection.setup.join(" && ")),
            variables: detection.variables,
        },
        findings: detection.findings,
        agent_prompt,
    }
}
