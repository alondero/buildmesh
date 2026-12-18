use std::collections::HashMap;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use super::types::{truncate, Turn};

pub(crate) const RUN_RECORD_TURNS: usize = 200;
pub(crate) const RUN_RECORD_PROMPTS: usize = 200;
pub(crate) const RUN_RECORD_COMMANDS: usize = 500;
const RUN_RECORD_TEXT_BYTES: usize = super::types::MAX_TURN_TEXT;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "TranscriptRunRecord.ts")]
pub enum RunCommandKind {
    Test,
    Build,
    Lint,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "TranscriptRunRecord.ts")]
pub enum RunCommandStatus {
    Succeeded,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "TranscriptRunRecord.ts")]
pub struct RunRecordCommand {
    pub command: String,
    pub kind: RunCommandKind,
    pub status: RunCommandStatus,
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "TranscriptRunRecord.ts")]
pub struct TranscriptRunRecord {
    pub prompts: Vec<String>,
    pub commands: Vec<RunRecordCommand>,
    pub final_message: Option<String>,
    pub truncated_prompts: bool,
    pub truncated_commands: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ToolOutcome {
    pub exit_code: Option<i32>,
    pub success: Option<bool>,
}

impl ToolOutcome {
    pub fn new(exit_code: Option<i32>, success: Option<bool>) -> Self {
        Self {
            exit_code,
            success: success.or_else(|| exit_code.map(|code| code == 0)),
        }
    }

    pub fn is_known(self) -> bool {
        self.exit_code.is_some() || self.success.is_some()
    }

    pub fn status(self) -> RunCommandStatus {
        if let Some(code) = self.exit_code {
            return if code == 0 {
                RunCommandStatus::Succeeded
            } else {
                RunCommandStatus::Failed
            };
        }
        match self.success {
            Some(true) => RunCommandStatus::Succeeded,
            Some(false) => RunCommandStatus::Failed,
            None => RunCommandStatus::Unknown,
        }
    }
}

static EXIT_CODE_LINE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?im)(?:^|\r?\n)\s*(?:exit\s+code|exit\s+status|(?:process|command)\s+exited\s+with\s+(?:code|status)|exited\s+with\s+(?:code|status))\s*[:=]?\s*(-?\d{1,3})\b",
    )
    .expect("exit-code result pattern compiles")
});

pub(crate) fn parse_exit_code_text(text: &str) -> Option<i32> {
    EXIT_CODE_LINE
        .captures(text)
        .and_then(|capture| capture.get(1))
        .and_then(|value| value.as_str().parse::<i32>().ok())
}

fn json_i32(value: &Value) -> Option<i32> {
    value
        .as_i64()
        .and_then(|number| i32::try_from(number).ok())
        .or_else(|| value.as_str()?.trim().parse::<i32>().ok())
}

pub(crate) fn structured_exit_code(value: &Value) -> Option<i32> {
    const POINTERS: &[&str] = &[
        "/exit_code",
        "/exitCode",
        "/details/exit_code",
        "/details/exitCode",
        "/metadata/exit_code",
        "/metadata/exitCode",
        "/result/exit_code",
        "/result/exitCode",
        "/state/metadata/exit_code",
        "/state/metadata/exitCode",
    ];
    POINTERS
        .iter()
        .find_map(|pointer| value.pointer(pointer).and_then(json_i32))
}

fn structured_success(value: &Value) -> Option<bool> {
    for pointer in [
        "/ok",
        "/success",
        "/is_error",
        "/isError",
        "/details/is_error",
        "/details/isError",
        "/metadata/is_error",
        "/metadata/isError",
    ] {
        if let Some(flag) = value.pointer(pointer).and_then(Value::as_bool) {
            return Some(
                if pointer.ends_with("error") || pointer.ends_with("Error") {
                    !flag
                } else {
                    flag
                },
            );
        }
    }
    if let Some(error) = value.get("error") {
        if let Some(flag) = error.as_bool() {
            return Some(!flag);
        }
        if error.as_str().is_some_and(|text| !text.trim().is_empty()) {
            return Some(false);
        }
    }
    None
}

pub(crate) fn outcome_from_result(value: &Value, text: &str) -> ToolOutcome {
    let exit_code = structured_exit_code(value).or_else(|| parse_exit_code_text(text));
    let success = structured_success(value);
    if exit_code.is_some() || success.is_some() {
        return ToolOutcome::new(exit_code, success);
    }
    if !text.trim().is_empty() {
        return outcome_from_text(text, None);
    }
    ToolOutcome::default()
}

pub(crate) fn outcome_from_text(text: &str, is_error: Option<bool>) -> ToolOutcome {
    let trimmed = text.trim();
    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            let outcome = outcome_from_result(&value, "");
            if outcome.is_known() {
                return outcome;
            }
        }
    }
    let exit_code = parse_exit_code_text(text);
    let success = is_error.map(|error| !error);
    ToolOutcome::new(exit_code, success)
}

#[derive(Debug, Default)]
pub(crate) struct RunRecordBuilder {
    prompts: Vec<String>,
    commands: Vec<RunRecordCommand>,
    pending: HashMap<String, usize>,
    final_message: Option<String>,
    truncated_prompts: bool,
    truncated_commands: bool,
}

impl RunRecordBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn prompt(&mut self, text: &str) {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        if self.prompts.len() == RUN_RECORD_PROMPTS {
            self.prompts.remove(0);
            self.truncated_prompts = true;
        }
        self.prompts.push(truncate(text, RUN_RECORD_TEXT_BYTES));
    }

    pub fn assistant_text(&mut self, text: &str) {
        let text = text.trim();
        if !text.is_empty() {
            self.final_message = Some(truncate(text, RUN_RECORD_TEXT_BYTES));
        }
    }

    pub fn tool_call(&mut self, call_id: Option<&str>, name: &str, input: &Value) {
        let Some(command) = command_from_call(name, input) else {
            return;
        };
        if self.commands.len() == RUN_RECORD_COMMANDS {
            self.commands.remove(0);
            self.pending.retain(|_, index| {
                if *index == 0 {
                    false
                } else {
                    *index -= 1;
                    true
                }
            });
            self.truncated_commands = true;
        }
        let index = self.commands.len();
        self.commands.push(RunRecordCommand {
            command: truncate(&command, RUN_RECORD_TEXT_BYTES),
            kind: classify_command(&command),
            status: RunCommandStatus::Unknown,
            exit_code: None,
        });
        if let Some(id) = call_id.map(str::trim).filter(|id| !id.is_empty()) {
            self.pending.insert(id.to_string(), index);
        }
    }

    pub fn tool_result(&mut self, call_id: &str, outcome: ToolOutcome) {
        let call_id = call_id.trim();
        let Some(index) = self.pending.remove(call_id) else {
            return;
        };
        if let Some(command) = self.commands.get_mut(index) {
            command.exit_code = outcome.exit_code;
            command.status = outcome.status();
        }
    }

    pub fn finish(self) -> TranscriptRunRecord {
        TranscriptRunRecord {
            prompts: self.prompts,
            commands: self.commands,
            final_message: self.final_message,
            truncated_prompts: self.truncated_prompts,
            truncated_commands: self.truncated_commands,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.prompts.is_empty() && self.commands.is_empty() && self.final_message.is_none()
    }
}

pub(crate) fn finish_builder(
    builder: RunRecordBuilder,
    saw_malformed: bool,
) -> Result<TranscriptRunRecord, super::UnavailableReason> {
    if builder.is_empty() {
        return Err(super::types::empty_or_shape_changed(saw_malformed));
    }
    Ok(builder.finish())
}

pub(crate) fn visit_lines(
    path: &std::path::Path,
    mut visit: impl FnMut(&str),
) -> Result<(), super::UnavailableReason> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).map_err(|_| super::UnavailableReason::Unreadable)?;
    for line in std::io::BufReader::new(file).lines() {
        let line = line.map_err(|_| super::UnavailableReason::Unreadable)?;
        visit(&line);
    }
    Ok(())
}

pub(crate) fn result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .or_else(|| item.get("text").and_then(Value::as_str))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

pub(crate) fn decoded_arguments(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(text)) => {
            serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.clone()))
        }
        Some(value) => value.clone(),
        None => Value::Null,
    }
}

pub(crate) fn default_from_reader<R: super::adapter::TranscriptReader + ?Sized>(
    reader: &R,
    path: &std::path::Path,
    session_id: &str,
) -> Result<TranscriptRunRecord, super::UnavailableReason> {
    let parsed = reader.read_tail(path, session_id, RUN_RECORD_TURNS)?;
    match super::types::build_tail(parsed) {
        super::types::TranscriptTail::Available {
            turns,
            last_assistant_message,
        } => Ok(from_turns(turns, last_assistant_message)),
        super::types::TranscriptTail::Unavailable { reason } => Err(reason),
    }
}

pub(crate) fn from_turns(
    turns: Vec<Turn>,
    last_assistant_message: Option<String>,
) -> TranscriptRunRecord {
    let mut builder = RunRecordBuilder::new();
    for turn in turns {
        if turn.role == "user" {
            builder.prompt(&turn.text);
        } else if turn.role == "assistant" {
            builder.assistant_text(&turn.text);
            for call in &turn.tool_calls {
                builder.tool_call(None, &call.name, &call.input);
            }
        }
    }
    if let Some(message) = last_assistant_message {
        builder.assistant_text(&message);
    }
    builder.finish()
}

pub(crate) fn command_from_call(name: &str, input: &Value) -> Option<String> {
    let command_like = is_command_like_tool(name);
    match input {
        Value::Object(map) => {
            for key in ["command", "cmd", "command_line", "commandLine", "script"] {
                if let Some(text) = map.get(key).and_then(command_value) {
                    return Some(text);
                }
            }
            if command_like {
                for key in ["line", "args", "arguments"] {
                    if let Some(text) = map.get(key).and_then(command_value) {
                        return Some(text);
                    }
                }
            }
            None
        }
        Value::String(text) => command_like.then(|| trimmed_non_empty(text)).flatten(),
        Value::Array(_) => command_like.then(|| command_value(input)).flatten(),
        _ => None,
    }
}

fn trimmed_non_empty(text: &str) -> Option<String> {
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn command_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => trimmed_non_empty(text),
        Value::Array(parts) => {
            let words: Vec<&str> = parts
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|word| !word.is_empty())
                .collect();
            if words.is_empty() {
                return None;
            }
            let first = normalize_program(words[0]);
            if is_shell_program(&first) && words.len() > 1 && words[1].starts_with('-') {
                return trimmed_non_empty(words[words.len() - 1]);
            }
            trimmed_non_empty(&words.join(" "))
        }
        _ => None,
    }
}

fn is_command_like_tool(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        "bash",
        "shell",
        "exec",
        "terminal",
        "command",
        "run",
        "sh",
        "zsh",
        "pwsh",
        "powershell",
        "cmd",
    ]
    .iter()
    .any(|needle| lower == *needle || lower.contains(needle))
}

fn normalize_program(program: &str) -> String {
    let trimmed = program.trim_matches(['"', '\'']);
    let name = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    for suffix in [".exe", ".cmd", ".bat", ".ps1"] {
        if let Some(stripped) = name.strip_suffix(suffix) {
            return stripped.to_string();
        }
    }
    name
}

fn is_shell_program(name: &str) -> bool {
    matches!(name, "bash" | "sh" | "zsh" | "pwsh" | "powershell" | "cmd")
}

pub(crate) fn classify_command(command: &str) -> RunCommandKind {
    let normalized = command
        .replace("&&", "\n")
        .replace("||", "\n")
        .replace([';', '|'], "\n");
    let mut best = RunCommandKind::Other;
    for segment in normalized.lines() {
        let kind = classify_segment(segment);
        if kind == RunCommandKind::Test {
            return RunCommandKind::Test;
        }
        if kind == RunCommandKind::Lint {
            best = RunCommandKind::Lint;
        } else if kind == RunCommandKind::Build && best == RunCommandKind::Other {
            best = RunCommandKind::Build;
        }
    }
    best
}

fn word_after_verb<'a>(args: &'a [String], verb: &str) -> Option<&'a String> {
    let position = args.iter().position(|arg| arg.eq_ignore_ascii_case(verb))?;
    args[position + 1..]
        .iter()
        .find(|arg| !arg.starts_with('-'))
}

fn classify_segment(segment: &str) -> RunCommandKind {
    let mut words: Vec<String> = segment
        .split_whitespace()
        .map(|word| word.trim_matches(['"', '\'']).to_string())
        .filter(|word| !word.is_empty())
        .collect();
    while words
        .first()
        .is_some_and(|word| word.contains('=') && !word.starts_with('='))
    {
        words.remove(0);
    }
    if words.is_empty() {
        return RunCommandKind::Other;
    }

    let mut index = 0;
    let program = normalize_program(&words[index]);
    if program == "cmd" {
        if let Some(position) = words.iter().position(|word| {
            matches!(
                word.to_ascii_lowercase().as_str(),
                "/c" | "/k" | "-c" | "-command"
            )
        }) {
            if position + 1 < words.len() {
                return classify_segment(&words[position + 1..].join(" "));
            }
        }
    }
    if matches!(program.as_str(), "powershell" | "pwsh") {
        if let Some(position) = words
            .iter()
            .position(|word| matches!(word.to_ascii_lowercase().as_str(), "-command" | "-c"))
        {
            if position + 1 < words.len() {
                return classify_segment(&words[position + 1..].join(" "));
            }
        }
    }
    if matches!(
        program.as_str(),
        "sudo" | "env" | "time" | "nohup" | "nice" | "command"
    ) && words.len() > 1
    {
        index += 1;
    }
    let program = normalize_program(&words[index]);
    let args = &words[index + 1..];

    if let Some(kind) = classify_runner(&program, args) {
        return kind;
    }
    classify_direct_program(&program, args)
}

fn classify_runner(program: &str, args: &[String]) -> Option<RunCommandKind> {
    let first = args
        .iter()
        .find(|arg| !arg.starts_with('-'))
        .map(|arg| arg.to_ascii_lowercase());
    match program {
        "npm" | "npm-cli" => {
            let verb = first?;
            match verb.as_str() {
                "test" | "t" | "tst" => Some(RunCommandKind::Test),
                "run" | "run-script" | "rum" | "urn" => word_after_verb(args, &verb)
                    .map(|script| classify_script_name(script))
                    .or(Some(RunCommandKind::Other)),
                "exec" => word_after_verb(args, &verb)
                    .map(|target| classify_direct_program(&normalize_program(target), &[]))
                    .or(Some(RunCommandKind::Other)),
                "build" | "b" => Some(RunCommandKind::Build),
                _ => Some(classify_script_name(&verb)),
            }
        }
        "pnpm" | "yarn" | "bun" => {
            let verb = first?;
            match verb.as_str() {
                "test" => Some(RunCommandKind::Test),
                "run" => word_after_verb(args, &verb)
                    .map(|script| classify_script_name(script))
                    .or(Some(RunCommandKind::Other)),
                "dlx" | "exec" | "x" => {
                    let target = word_after_verb(args, &verb).map(|arg| normalize_program(arg));
                    target.map(|target| classify_direct_program(&target, &[]))
                }
                "build" => Some(RunCommandKind::Build),
                "lint" | "typecheck" | "check" => Some(classify_script_name(&verb)),
                _ => Some(classify_script_name(&verb)),
            }
        }
        "npx" | "pnpx" | "bunx" => {
            let target_index = args.iter().position(|arg| !arg.starts_with('-'))?;
            let target = normalize_program(&args[target_index]);
            Some(classify_direct_program(&target, &args[target_index + 1..]))
        }
        "cargo" => Some(match first?.as_str() {
            "test" | "nextest" | "t" => RunCommandKind::Test,
            "clippy" | "fmt" => RunCommandKind::Lint,
            "build" | "check" | "doc" | "b" | "c" => RunCommandKind::Build,
            _ => RunCommandKind::Other,
        }),
        "go" => Some(match first?.as_str() {
            "test" => RunCommandKind::Test,
            "build" | "install" => RunCommandKind::Build,
            "vet" | "fmt" => RunCommandKind::Lint,
            _ => RunCommandKind::Other,
        }),
        "dotnet" => Some(match first?.as_str() {
            "test" => RunCommandKind::Test,
            "build" | "compile" | "publish" => RunCommandKind::Build,
            "format" => RunCommandKind::Lint,
            _ => RunCommandKind::Other,
        }),
        "mvn" | "mvnw" => {
            let has = |needle: &str| args.iter().any(|arg| arg.eq_ignore_ascii_case(needle));
            Some(if has("test") || has("verify") {
                RunCommandKind::Test
            } else if has("package") || has("compile") || has("install") || args.is_empty() {
                RunCommandKind::Build
            } else {
                RunCommandKind::Other
            })
        }
        "gradle" | "gradlew" => {
            let has = |needle: &str| args.iter().any(|arg| arg.eq_ignore_ascii_case(needle));
            Some(if has("test") || has("check") || has("verify") {
                RunCommandKind::Test
            } else if has("build") || has("assemble") || args.is_empty() {
                RunCommandKind::Build
            } else {
                RunCommandKind::Other
            })
        }
        "make" | "gmake" => {
            let tokens: Vec<String> = args
                .iter()
                .filter(|arg| !arg.starts_with('-'))
                .map(|arg| arg.to_ascii_lowercase())
                .collect();
            if tokens
                .iter()
                .any(|arg| arg == "test" || arg == "tests" || arg == "check" || arg == "verify")
            {
                Some(RunCommandKind::Test)
            } else if tokens.iter().any(|arg| arg == "lint") {
                Some(RunCommandKind::Lint)
            } else if tokens.is_empty() || tokens.iter().any(|arg| arg == "build" || arg == "all") {
                Some(RunCommandKind::Build)
            } else {
                Some(RunCommandKind::Other)
            }
        }
        "python" | "python3" | "py" => {
            let position = args.iter().position(|arg| arg == "-m")?;
            let module = normalize_program(args.get(position + 1)?);
            Some(classify_direct_program(&module, &args[position + 2..]))
        }
        "deno" => Some(match first?.as_str() {
            "test" => RunCommandKind::Test,
            "lint" | "fmt" => RunCommandKind::Lint,
            "compile" | "bundle" | "build" | "check" => RunCommandKind::Build,
            _ => RunCommandKind::Other,
        }),
        "uv" | "poetry" | "pipenv" => {
            let verb = first?;
            Some(match verb.as_str() {
                "run" => word_after_verb(args, &verb)
                    .map(|arg| classify_direct_program(&normalize_program(arg), &[]))
                    .unwrap_or(RunCommandKind::Other),
                "pytest" | "test" => RunCommandKind::Test,
                "build" => RunCommandKind::Build,
                _ => RunCommandKind::Other,
            })
        }
        _ => None,
    }
}

fn classify_script_name(script: &str) -> RunCommandKind {
    let name = script.trim_matches(['"', '\'']).to_ascii_lowercase();
    if name.contains("lint") || name.contains("fmt") || name.contains("format") {
        RunCommandKind::Lint
    } else if name.contains("test")
        || name.contains("spec")
        || name.contains("verify")
        || name.contains("e2e")
        || name.contains("coverage")
    {
        RunCommandKind::Test
    } else if name.contains("build")
        || name.contains("compile")
        || name.contains("bundle")
        || name.contains("typecheck")
        || name.contains("type-check")
        || name.contains("check")
    {
        RunCommandKind::Build
    } else {
        RunCommandKind::Other
    }
}

fn classify_direct_program(program: &str, args: &[String]) -> RunCommandKind {
    let lower_args: Vec<String> = args.iter().map(|arg| arg.to_ascii_lowercase()).collect();
    match program {
        "vitest" | "jest" | "mocha" | "ava" | "tap" | "pytest" | "py.test" | "unittest" | "tox"
        | "nox" | "rspec" | "phpunit" | "karma" | "cypress" | "playwright" | "testcafe"
        | "nightwatch" | "nextest" => RunCommandKind::Test,
        "eslint" | "tslint" | "biome" | "stylelint" | "prettier" | "ruff" | "flake8" | "pylint"
        | "mypy" | "pyright" | "golangci-lint" | "rubocop" | "shellcheck" | "hadolint"
        | "rustfmt" | "clippy-driver" | "ktlint" | "swiftlint" => RunCommandKind::Lint,
        "tsc" | "webpack" | "rollup" | "esbuild" | "parcel" | "xcodebuild" | "msbuild"
        | "bazel" | "buck" | "cmake" | "ninja" | "turbo" | "nx" | "vite" => {
            if program == "vite"
                && !lower_args.iter().any(|arg| arg == "build")
                && lower_args.iter().any(|arg| arg == "test")
            {
                RunCommandKind::Test
            } else if program == "turbo" || program == "nx" {
                if lower_args.iter().any(|arg| arg == "test") {
                    RunCommandKind::Test
                } else if lower_args.iter().any(|arg| arg == "lint") {
                    RunCommandKind::Lint
                } else if lower_args.iter().any(|arg| arg == "build") {
                    RunCommandKind::Build
                } else {
                    RunCommandKind::Other
                }
            } else {
                RunCommandKind::Build
            }
        }
        "gradle" | "gradlew" | "mvn" | "mvnw" | "make" | "gmake" | "cargo" | "go" | "dotnet"
        | "npm" | "npm-cli" | "pnpm" | "yarn" | "bun" | "npx" | "pnpx" | "bunx" | "deno"
        | "python" | "python3" | "py" | "uv" | "poetry" | "pipenv" => {
            classify_segment(&format!("{} {}", program, lower_args.join(" ")))
        }
        "eslint-config" | "husky" | "pre-commit" | "lefthook" => RunCommandKind::Lint,
        _ => {
            if program.starts_with("test")
                || program.ends_with("-test")
                || program.ends_with("_test")
            {
                RunCommandKind::Test
            } else if program.starts_with("lint") || program.contains("eslint") {
                RunCommandKind::Lint
            } else {
                RunCommandKind::Other
            }
        }
    }
}

#[cfg(test)]
#[path = "run_record_tests.rs"]
mod tests;
