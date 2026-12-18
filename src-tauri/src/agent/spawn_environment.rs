//! OS-axis seam — wraps a provider's `SpawnRecipe` in the right shell for the
//! runtime environment.
//!
//! - WSL on Windows: `wsl.exe -d <distro> --cd <path> --exec sh -lc ...`
//! - WSL on Linux: direct invocation
//! - macOS, sandbox requested: `sandbox-exec -f <profile.sb> <binary> <args...>`
//!   (Seatbelt containment to the worktree — see `agent::sandbox`, issue #497)
//! - macOS, sandbox not requested: direct invocation
//! - Windows native + PowerShell shell: `powershell.exe -NoLogo -EncodedCommand <base64>`
//!   (used by Codex so ANSI escapes propagate correctly through ConPTY). When
//!   the node's directory is UNC and the executable is a batch shim, this
//!   becomes `cmd.exe /d /c <temp-batch.cmd>`, where the batch `pushd`s the
//!   quoted directory and then loads a companion PowerShell script — cmd.exe
//!   rejects a UNC current directory, and a batch file is the only place a
//!   `&`-containing directory can be quoted so cmd parses it as one argument.
//!   See [`needs_unc_pushd`] and [`mapped_launch_batch`].
//! - Windows native + Direct: spawn the binary directly (rare; mainly for tests)
//!
//! "Sandbox requested" means the Mesh flag is on *and* the developer gate is
//! open ([`crate::sandbox::sandbox_requested`]); the feature is experimental
//! and inert in shipped builds (#2034). Because a requested sandbox is a
//! promise, [`wrap`] is fallible: the macOS Seatbelt profile is written during
//! command assembly, so a write failure returns `Err` rather than degrading to
//! an unsandboxed spawn.
//!
//! The module also owns spawn-environment hygiene that is not a harness's to
//! decide: [`CLAUDE_SESSION_MARKER_ENV_VARS`] and the scrub that drops them
//! from both the PTY spawn ([`wrap`]) and the pipe-based background spawn
//! ([`background_command`]), so an agent Buildmesh launched from inside a
//! Claude Code session does not inherit that session's markers (#2136).

use crate::agent::provider::{SpawnRecipe, WindowsShell};
use crate::models::EnvType;
use crate::pty;
use portable_pty::CommandBuilder;

/// Environment a launching Claude Code session hands to every process it
/// spawns, so each can tell it belongs to *that* session.
///
/// Buildmesh inherits the whole set whenever the app itself was started from a
/// Claude Code session's shell — an agent running `scripts\run-dev.ps1` for
/// `/use`, `/verify` or `/verify-ui` — and then hands it straight back to the
/// agents it spawns. `CLAUDE_CODE_CHILD_SESSION` is the damaging one: Claude
/// Code reads it and starts with "Transcript saving is off — inherited
/// CLAUDE_CODE_CHILD_SESSION marker", writes no
/// `~/.claude/projects/<dir>/<session>.jsonl`, and every transcript consumer
/// downstream (a Circuit's first gate, session recovery) parks on a transcript
/// that will never exist. The rest leak the launching session's identity and,
/// for the messaging token and socket, its credentials into another agent
/// process. Issue #2136.
///
/// This is an explicit list, never a `CLAUDE*` prefix rule. Buildmesh sets
/// `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and
/// `CLAUDE_CODE_AUTO_COMPACT_WINDOW` on purpose for the MiniMax naming
/// side-channel (`provider_conf::minimax_backend_env`), and `CLAUDE_CONFIG_DIR`
/// for the Windows sandbox; a prefix rule would silently undo them. A
/// deliberately-set value also survives by ordering rather than by exclusion:
/// the harness environment policy and per-profile backend env are layered on
/// top in `agent::spawn::command` *after* this scrub has run.
pub const CLAUDE_SESSION_MARKER_ENV_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_BRIDGE_SESSION_ID",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
];

/// Drop the launching session's markers from a PTY agent spawn.
///
/// `portable_pty::CommandBuilder` seeds itself from the live process
/// environment, so `env_remove` clears an *inherited* value, not just one this
/// process set — that is the whole mechanism, and the reason a caller cannot
/// fix this by not setting the variables.
fn strip_claude_session_markers(cmd: &mut CommandBuilder) {
    for key in CLAUDE_SESSION_MARKER_ENV_VARS {
        cmd.env_remove(key);
    }
}

/// The same scrub for the pipe-based background launches (`agent::background`:
/// session naming, circuit classifiers). Those build a `std::process::Command`
/// rather than a `CommandBuilder`, so they cannot share the loop above, and
/// they are a second instance of the same leak — a backgrounded
/// `claude --print` inherits the same markers the interactive agent must not.
fn strip_claude_session_markers_from_command(cmd: &mut std::process::Command) {
    for key in CLAUDE_SESSION_MARKER_ENV_VARS {
        cmd.env_remove(key);
    }
}

/// Encode a command string for PowerShell's -EncodedCommand parameter.
/// -EncodedCommand decodes the Base64 payload into a PowerShell *script* and
/// runs it. That avoids PowerShell's argument tokenizer (which would mangle
/// `<>()` and backticks), but the decoded text is still parsed as PowerShell,
/// so newlines and special tokens at the script's top level become statements.
/// Always pair this with [`format_powershell_command`] to keep prefill text
/// inside a single-quoted string literal.
fn encode_for_powershell(cmd: &str) -> String {
    crate::env::encode_powershell(cmd)
}

/// Quote a single PowerShell argument as a single-quoted string literal.
/// Shared PowerShell quoting escapes ASCII and smart apostrophes. Newlines,
/// backticks, brackets and `$` remain literal inside the quoted string.
fn ps_single_quote(s: &str) -> String {
    crate::env::powershell_literal(s)
}

fn powershell_native_args(args: &[String]) -> Vec<String> {
    args.iter()
        .map(|arg| {
            let mut escaped = String::with_capacity(arg.len());
            let mut backslashes = 0;
            for ch in arg.chars() {
                match ch {
                    '\\' => backslashes += 1,
                    '"' => {
                        escaped.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                        backslashes = 0;
                    }
                    _ => {
                        escaped.extend(std::iter::repeat_n('\\', backslashes));
                        backslashes = 0;
                    }
                }
                if ch != '\\' {
                    escaped.push(ch);
                }
            }
            escaped.extend(std::iter::repeat_n('\\', backslashes));
            escaped
        })
        .collect()
}

/// Build a PowerShell script that invokes `binary` with `args`, with every
/// token wrapped in single quotes and dispatched via the call operator (`&`).
/// This ensures arguments containing newlines or PowerShell-significant chars
/// (backticks, `<>`, parentheses, `|`, `;`, `$`, `#`, `&`, brackets, list
/// markers like `1.`) are passed through as literal strings rather than being
/// parsed as new statements when the script is decoded by `-EncodedCommand`.
fn format_powershell_command(binary: &str, args: &[String]) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(args.len() + 1);
    parts.push(ps_single_quote(binary));
    for a in args {
        parts.push(ps_single_quote(a));
    }
    format!("& {}", parts.join(" "))
}

/// True when `path` is a Windows UNC path in either separator style — the form
/// both cmd.exe and PowerShell treat as "not a drive".
fn is_unc_path(path: &str) -> bool {
    path.starts_with("\\\\") || path.starts_with("//")
}

/// True when the file can only be executed by handing it to `cmd.exe`.
fn is_batch_shim(executable: &str) -> bool {
    matches!(
        std::path::Path::new(executable)
            .extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("cmd" | "bat")
    )
}

/// Whether this spawn has to establish a UNC directory through cmd's `pushd`
/// rather than inherit one.
///
/// PowerShell runs a `.cmd`/`.bat` shim by delegating to `cmd.exe /c`, and
/// cmd.exe rejects a UNC current directory: it reports that UNC paths are
/// unsupported and silently continues in `C:\Windows`, leaving the agent with
/// no repository, no worktree, and no transcript where Buildmesh expects one.
/// A node whose runtime is Windows but whose directory lives in WSL is spawned
/// with exactly such a directory, because `apply_harness_runtime` hands the
/// spawn that directory's UNC host path.
///
/// A `.exe` or a bare stem is launched by PowerShell itself and never reaches
/// cmd.exe, so it needs no mapping, and PowerShell accepts a UNC current
/// directory. A drive-letter directory is not UNC at all, and the `.cmd`
/// launch works there today.
///
/// This is deliberately a property of the *command* and not a filesystem
/// probe. On the `WindowsInterop` arm Buildmesh runs on the Linux host, so
/// asking whether a Windows path exists would query the wrong filesystem and
/// silently decline — which is what an earlier revision of this fix did, and
/// why it never fired on the route that needed it.
fn needs_unc_pushd(executable: &str, spawn_path: &str) -> bool {
    is_unc_path(spawn_path) && is_batch_shim(executable)
}

/// The batch file the mapped spawn runs.
///
/// The node directory is quoted inside the file rather than carried on the
/// outer command line, where portable-pty's argument quoting leaves some cmd
/// metacharacters exposed. Percent signs are doubled because cmd expands them
/// inside batch files even within quotes. The batch carries the directory
/// itself, so this route needs no directory variable forwarded through WSLENV.
///
/// Only the short, encoded loader is inline. Encoding the full spawn script
/// here would spend cmd's 8,191-character batch-line budget on Base64 expansion.
fn mapped_launch_batch(encoded: &str, directory: &str) -> String {
    format!(
        "@echo off\r\n\
         rem Keep the directory quoted in the file and escape batch percent signs.\r\n\
         rem Fail closed if the share cannot be mapped, so the agent reports it\r\n\
         rem instead of quietly running somewhere else.\r\n\
         pushd \"{}\"\r\n\
         if errorlevel 1 exit /b 1\r\n\
         powershell.exe -NoLogo -NoProfile -EncodedCommand {encoded}\r\n",
        directory.replace('%', "%%").replace('"', "\"\"")
    )
}

/// Where the one-shot batch file is written, and the name `cmd.exe` is given.
///
/// The two differ on `WindowsInterop`. Buildmesh runs on the Linux host and
/// writes through `/mnt/c/...`, which is the same directory as
/// `C:\Users\...` — but `cmd.exe` is a Windows process and cannot resolve a
/// `/mnt/c/...` path. Passing the host path is how this route hung with a
/// Windows-format argument that Windows could not open: `cmd.exe` reported an
/// unrecognised path and then blocked on a PTY the spawner was not reading.
struct MappedLaunchTarget {
    /// The filesystem Buildmesh writes the file through.
    write_path: std::path::PathBuf,
    /// The path handed to `cmd.exe /c`, in Windows form.
    windows_path: String,
}

impl MappedLaunchTarget {
    fn native() -> Self {
        let directory = std::env::temp_dir();
        Self {
            windows_path: directory.to_string_lossy().into_owned(),
            write_path: directory,
        }
    }
}

/// Resolve a Windows-visible directory for the companion launch files.
/// A Linux host's `/tmp` is not openable by Windows-side cmd.exe.
fn mapped_launch_directory(env_type: EnvType) -> Result<MappedLaunchTarget, String> {
    // `is_wsl_host` is the discriminator, not just the env type. On a Windows
    // host an interop spawn is not a real configuration, so the native shape is
    // harmless and keeps this path testable there; on a WSL host `/tmp` is the
    // guest's and must never be handed to cmd.exe.
    if env_type != EnvType::WindowsInterop || !crate::env::is_wsl_host() {
        return Ok(MappedLaunchTarget::native());
    }
    let home = crate::env::windows_home().ok_or_else(|| {
        "a mapped WindowsInterop spawn needs a Windows-visible batch file, but the Windows \
         user profile could not be resolved from the WSL host"
            .to_string()
    })?;
    // Built as a Windows path, and deliberately *not* run through
    // `windows_cli_home`: that returns the host-side spelling of a Windows
    // path, which is correct for opening a file from Linux and wrong for
    // telling Windows where it is.
    let windows_dir = format!(
        "{}\\{}",
        home.trim_end_matches('\\'),
        "AppData\\Local\\Temp"
    );
    let write_path = std::path::PathBuf::from(crate::env::to_host_path(&windows_dir));
    Ok(MappedLaunchTarget {
        windows_path: windows_dir,
        write_path,
    })
}

/// Characters cmd.exe treats as something other than path text when they appear
/// on its command line.
///
/// Unlike the node directory written inside the batch, this path is passed as
/// `cmd.exe /c <path>` — command text, which cmd expands before it runs. A temp
/// directory containing a segment like `%USERNAME%` is therefore
/// substituted before the script is even opened, and the spawn fails or reaches
/// the wrong file. `!` is included for the same reason: delayed expansion is off
/// by default, but it is a policy setting rather than a guarantee.
fn has_cmd_metacharacter(path: &str) -> bool {
    path.chars().any(|c| "&|<>()^\"%!".contains(c))
}

const CMD_LINE_ENV: &str = "BUILDMESH_CMD_LINE";

fn cmd_quote_argument(argument: &str) -> String {
    let mut quoted = String::with_capacity(argument.len() + 2);
    quoted.push('"');
    let chars: Vec<char> = argument.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        let mut backslashes = 0;
        while index < chars.len() && chars[index] == '\\' {
            backslashes += 1;
            index += 1;
        }
        if index == chars.len() {
            quoted.extend(std::iter::repeat_n('\\', backslashes * 2));
            break;
        }
        if chars[index] == '"' {
            quoted.extend(std::iter::repeat_n('\\', backslashes * 2));
            quoted.push_str("\"\"");
        } else {
            quoted.extend(std::iter::repeat_n('\\', backslashes));
            quoted.push(chars[index]);
        }
        index += 1;
    }
    quoted.push('"');
    quoted
}

fn cmd_command_line(executable: &str, args: &[String], unc_spawn_path: Option<&str>) -> String {
    let mut line = String::new();
    if let Some(path) = unc_spawn_path {
        line.push_str("pushd \"");
        line.push_str(&path.replace('"', "\"\""));
        line.push_str("\" && ");
    }
    line.push_str(&cmd_quote_argument(executable));
    for argument in args {
        line.push(' ');
        line.push_str(&cmd_quote_argument(argument));
    }
    line
}

fn ensure_cmd_shell_line_fits(line: &str, executable: &str) -> Result<(), String> {
    let prefix =
        windows_command_line_chars("cmd.exe", &["/d".into(), "/s".into(), "/c".into()]) + 1;
    let spent = prefix + line.encode_utf16().count();
    if spent > CMD_EXE_COMMAND_LINE_CHARS {
        return Err(command_line_error(
            executable,
            spent,
            CMD_EXE_COMMAND_LINE_CHARS,
            "the cmd.exe command line that runs it",
        ));
    }
    Ok(())
}

/// Delete batch files abandoned by an earlier run, once per process.
///
/// The file cannot be deleted by the batch itself: cmd.exe reads a batch file
/// incrementally, so `del "%~f0"` removes it and the *next* read fails with
/// *The batch file cannot be found*. Nor can the child clean up after itself.
/// So the leftovers are swept instead, by age — long enough that no live
/// agent's script is a candidate, and a locked file simply fails to delete.
fn sweep_stale_mapped_batches(directory: &std::path::Path) {
    static SWEPT: std::sync::Once = std::sync::Once::new();
    SWEPT.call_once(|| {
        let Ok(entries) = std::fs::read_dir(directory) else {
            return;
        };
        let cutoff =
            std::time::SystemTime::now().checked_sub(std::time::Duration::from_secs(24 * 60 * 60));
        let Some(cutoff) = cutoff else { return };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with(MAPPED_BATCH_PREFIX)
                || !(name.ends_with(".cmd") || name.ends_with(".ps1"))
            {
                continue;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            let Ok(modified) = metadata.modified() else {
                continue;
            };
            if modified < cutoff {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    });
}

const MAPPED_BATCH_PREFIX: &str = "buildmesh-mapped-spawn-";

/// Write a batch file and its companion PowerShell script.
///
/// The name carries a random suffix from `tempfile`: a pid-and-counter name
/// restarts its counter after a process restart, so the same pid could
/// overwrite a file a still-running `cmd.exe` holds open.
fn write_mapped_launch_batch(
    target: &MappedLaunchTarget,
    script: &str,
    directory: &str,
) -> Result<String, String> {
    sweep_stale_mapped_batches(&target.write_path);
    let mut file = tempfile::Builder::new()
        .prefix(MAPPED_BATCH_PREFIX)
        .suffix(".cmd")
        .tempfile_in(&target.write_path)
        .map_err(|error| {
            format!(
                "creating the mapped spawn script in {}: {error}",
                target.write_path.display()
            )
        })?;
    let name = file
        .path()
        .file_name()
        .ok_or_else(|| "the mapped spawn script has no file name".to_string())?;
    let windows_path = format!("{}\\{}", target.windows_path, name.to_string_lossy());
    if has_cmd_metacharacter(&windows_path) {
        // Unlike the node directory, this path cannot travel in an environment
        // variable: it is what tells cmd.exe which script to run. A Windows
        // account name containing `&` would otherwise split the command line
        // and execute the tail, so refuse rather than mis-spawn.
        return Err(format!(
            "the temp directory for a mapped spawn contains a character cmd.exe treats as a \
             command operator: {windows_path}"
        ));
    }
    let script_path = file.path().with_extension("ps1");
    let script_handle = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&script_path)
        .map_err(|error| format!("creating the mapped PowerShell script: {error}"))?;
    let mut script_file = tempfile::NamedTempFile::from_parts(
        script_handle,
        tempfile::TempPath::try_from_path(&script_path)
            .map_err(|error| format!("tracking the mapped PowerShell script: {error}"))?,
    );
    std::io::Write::write_all(&mut script_file, script.as_bytes())
        .map_err(|error| format!("writing the mapped PowerShell script: {error}"))?;
    let windows_script = format!(
        "{}\\{}",
        target.windows_path,
        script_path
            .file_name()
            .ok_or_else(|| "the mapped PowerShell script has no file name".to_string())?
            .to_string_lossy()
    );
    // Read as UTF-8 through .NET and invoke as a script block: -File would add
    // an execution-policy dependency, and Windows PowerShell's default file
    // decoding would corrupt non-ASCII prompts without a BOM.
    let loader = format!(
        "$ErrorActionPreference = 'Stop'; & ([scriptblock]::Create([IO.File]::ReadAllText({}))); exit $LASTEXITCODE",
        ps_single_quote(&windows_script)
    );
    let encoded = encode_for_powershell(&loader);
    let spent = POWERSHELL_ENCODED_PREFIX.len() + encoded.len();
    if spent > CMD_EXE_COMMAND_LINE_CHARS {
        return Err(format!(
            "the mapped spawn loader needs a {spent} character PowerShell command line, over \
             cmd.exe's {CMD_EXE_COMMAND_LINE_CHARS} character batch-line limit"
        ));
    }
    std::io::Write::write_all(
        &mut file,
        mapped_launch_batch(&encoded, directory).as_bytes(),
    )
    .map_err(|error| format!("writing the mapped spawn batch: {error}"))?;
    let (_script_handle, kept_script) = script_file
        .keep()
        .map_err(|error| format!("releasing the mapped PowerShell script: {error}"))?;
    if let Err(error) = file.keep() {
        let _ = std::fs::remove_file(kept_script);
        return Err(format!("releasing the mapped spawn batch: {error}"));
    }
    Ok(windows_path)
}

/// Windows' per-process command-line limit. CreateProcess accepts at most
/// 32,767 characters on one command line, and there is no shell-side
/// workaround: a launch over it cannot run at all.
pub(crate) const WINDOWS_PROCESS_COMMAND_LINE_CHARS: usize = 32_767;

/// `cmd.exe`'s own, much tighter limit. It parses only the first 8,191
/// characters of the command line it is handed and answers the rest with *The
/// command line is too long.* on its output stream. PowerShell reaches a
/// `.cmd` / `.bat` shim — which is how an npm-installed Codex is shipped —
/// by handing exactly such a line to `cmd.exe /c`, so a PowerShell launch
/// crosses two limits, not one (#2184).
pub(crate) const CMD_EXE_COMMAND_LINE_CHARS: usize = 8_191;

/// The fixed part of a `powershell.exe -EncodedCommand` launch's command line.
const POWERSHELL_ENCODED_PREFIX: &str = "powershell.exe -NoLogo -NoProfile -EncodedCommand ";

/// Return the number of UTF-16 code units needed for one Windows command-line
/// argument using the quoting rules used by `Command`. Quotes and backslashes
/// before quotes are doubled, so a byte-count approximation can accept a line
/// that `cmd.exe` still rejects near its limit.
fn windows_argument_command_line_chars(argument: &str) -> usize {
    let needs_quotes = argument.is_empty()
        || argument
            .chars()
            .any(|character| character.is_whitespace() || character == '"');
    if !needs_quotes {
        return argument.encode_utf16().count();
    }

    let mut chars = 2; // surrounding quotes
    let mut backslashes = 0;
    for character in argument.chars() {
        if character == '\\' {
            backslashes += 1;
        } else if character == '"' {
            chars += backslashes * 2 + 2;
            backslashes = 0;
        } else {
            chars += backslashes + character.len_utf16();
            backslashes = 0;
        }
    }
    chars + backslashes * 2
}

fn windows_command_line_chars(executable: &str, args: &[String]) -> usize {
    windows_argument_command_line_chars(executable)
        + args
            .iter()
            .map(|arg| 1 + windows_argument_command_line_chars(arg))
            .sum::<usize>()
}

fn powershell_command_line_chars(encoded_script: &str) -> usize {
    windows_command_line_chars(
        "powershell.exe",
        &[
            "-NoLogo".into(),
            "-NoProfile".into(),
            "-EncodedCommand".into(),
            encoded_script.into(),
        ],
    )
}

fn cmd_command_line_chars(args: &[String]) -> usize {
    windows_command_line_chars("cmd.exe", args)
}

fn command_line_error(executable: &str, spent: usize, limit: usize, via: &str) -> String {
    format!(
        "the launch of {executable} spends {spent} characters on {via}, over Windows' \
         {limit}-character command-line limit; shorten the initial prompt or the \
         harness's extra arguments"
    )
}

fn ensure_powershell_command_line_fits(script: &str) -> Result<(), String> {
    let encoded = encode_for_powershell(script);
    let spent = powershell_command_line_chars(&encoded);
    if spent > WINDOWS_PROCESS_COMMAND_LINE_CHARS {
        return Err(command_line_error(
            "powershell.exe",
            spent,
            WINDOWS_PROCESS_COMMAND_LINE_CHARS,
            "the encoded PowerShell process command line",
        ));
    }
    Ok(())
}

fn ensure_cmd_command_line_fits(executable: &str, args: &[String]) -> Result<(), String> {
    let mut command_args = vec!["/d".into(), "/c".into(), executable.into()];
    command_args.extend_from_slice(args);
    ensure_cmd_arguments_fit(&command_args, executable)
}

fn ensure_cmd_arguments_fit(command_args: &[String], executable: &str) -> Result<(), String> {
    let spent = cmd_command_line_chars(command_args);
    if spent > WINDOWS_PROCESS_COMMAND_LINE_CHARS {
        return Err(command_line_error(
            executable,
            spent,
            WINDOWS_PROCESS_COMMAND_LINE_CHARS,
            "the cmd.exe process command line",
        ));
    }
    if spent > CMD_EXE_COMMAND_LINE_CHARS {
        return Err(command_line_error(
            executable,
            spent,
            CMD_EXE_COMMAND_LINE_CHARS,
            "the cmd.exe command line that runs it",
        ));
    }
    Ok(())
}

/// Refuse a Windows launch whose assembled command line cannot fit the limits
/// above, instead of spawning a shell that prints *The command line is too
/// long.* into the node's terminal and exits (#2184).
///
/// A launch's arguments travel twice under the `PowerShell` arm: once inside
/// the Base64 script this process hands `powershell.exe`, and again inside the
/// line PowerShell builds for the child it starts. Only the child's line has a
/// second, tighter limit — and only when the child has to be reached through
/// `cmd.exe`, which is how PowerShell runs a batch shim.
fn ensure_windows_command_line_fits(
    windows_shell: WindowsShell,
    executable: &str,
    args: &[String],
    encoded_script: Option<&str>,
) -> Result<(), String> {
    match windows_shell {
        WindowsShell::PowerShell => {
            if let Some(script) = encoded_script {
                ensure_powershell_command_line_fits(script)?;
            }
            if is_batch_shim(executable) {
                ensure_cmd_command_line_fits(executable, args)?;
            }
        }
        WindowsShell::Cmd => ensure_cmd_command_line_fits(executable, args)?,
        WindowsShell::Direct => {
            let spent = windows_command_line_chars(executable, args);
            if spent > WINDOWS_PROCESS_COMMAND_LINE_CHARS {
                return Err(command_line_error(
                    executable,
                    spent,
                    WINDOWS_PROCESS_COMMAND_LINE_CHARS,
                    "the process command line",
                ));
            }
        }
    }
    Ok(())
}

/// Build the Windows-native invocation for a PowerShell-wrapped spawn.
///
/// Normally that is `powershell.exe -EncodedCommand <script>`. When `mapped`
/// carries a directory, cmd's `pushd` establishes it first and PowerShell runs
/// inside the drive it mapped: cmd.exe can only be given a drive-letter current
/// directory, so cmd is the shell that has to do the mapping. That mapping runs
/// from [`mapped_launch_batch`] so the directory never appears on a command
/// line. The agent's argv stays in the companion script, preserving the
/// literal PowerShell arguments from `format_powershell_command`.
///
/// The batch file is swept by age rather than deleted when the child exits:
/// cmd.exe reads a batch file incrementally, so neither the batch's own
/// `del "%~f0"` nor an early delete works — both leave cmd unable to read the
/// next line. See [`sweep_stale_mapped_batches`].
fn powershell_spawn(
    env_type: EnvType,
    script: &str,
    mapped: Option<&str>,
) -> Result<CommandBuilder, String> {
    // -NoProfile skips loading the user's PowerShell profile, which can add
    // hundreds of ms (modules, prompt frameworks) to *every* agent spawn. This
    // shell only needs to relay the agent CLI's ANSI output through ConPTY — it
    // never touches profile state, and the agent binary is already resolved to
    // an absolute path.
    let Some(directory) = mapped else {
        let encoded = encode_for_powershell(script);
        tracing::info!("spawn_environment: building powershell.exe for the spawn script");
        let mut c = CommandBuilder::new("powershell.exe");
        c.args(["-NoLogo", "-NoProfile", "-EncodedCommand", &encoded]);
        return Ok(c);
    };
    tracing::info!("spawn_environment: mapping the UNC spawn directory through a cmd pushd script");
    let launch = mapped_launch_directory(env_type)?;
    let batch = write_mapped_launch_batch(&launch, script, directory)?;
    let mut c = CommandBuilder::new("cmd.exe");
    c.args(["/d", "/c", &batch]);
    Ok(c)
}

/// The single decision of how a Windows-side spawn establishes its working
/// directory, consumed by all three sites that need to agree on it: the
/// interop branch that builds the script, the native `PowerShell` arm that
/// builds the command, and the gate that decides whether the process inherits a
/// working directory at all.
///
/// They have to agree. A mapped spawn that still receives the UNC makes cmd.exe
/// print *Defaulting to Windows directory* and continue, so the agent looks
/// broken while quietly working; an unmapped spawn that drops the directory
/// falls back to `USERPROFILE` and opens in the home folder instead of the
/// node's. `WindowsShell::Direct` is the case that proves it — it establishes
/// no location of its own, so it must both map and keep the directory.
///
/// Only the PowerShell arms map. The `Cmd` arms run `pushd` inside their own
/// command already and keep the working directory they have always had; see
/// the note in [`needs_unc_pushd`] about why that arm still hands cmd.exe a
/// UNC path.
fn maps_directory_with_pushd(
    env_type: EnvType,
    windows_shell: WindowsShell,
    executable: &str,
    spawn_path: &str,
) -> bool {
    match env_type {
        // Built by `wsl.exe`; the agent runs in the guest, where a Windows
        // drive mapping would mean nothing.
        EnvType::Wsl => false,
        EnvType::Windows | EnvType::WindowsInterop => {
            windows_shell == WindowsShell::PowerShell && needs_unc_pushd(executable, spawn_path)
        }
    }
}

/// Discovery can find an NVM entrypoint outside a GUI app's PATH, but its
/// `#!/usr/bin/env node` shebang still needs the sibling runtime on PATH.
fn path_with_executable_dir(
    executable: &str,
    inherited: Option<&std::ffi::OsStr>,
) -> Result<Option<std::ffi::OsString>, String> {
    let executable = std::path::Path::new(executable);
    if !executable.is_absolute() {
        return Ok(None);
    }
    let Some(directory) = executable.parent() else {
        return Ok(None);
    };
    let mut directories = vec![directory.to_path_buf()];
    if let Some(path) = inherited {
        directories.extend(std::env::split_paths(path));
    }
    std::env::join_paths(directories)
        .map(Some)
        .map_err(|error| format!("Cannot add agent directory to PATH: {error}"))
}

/// Pipe-based background tasks still need the adapter's Windows shell for npm shims.
pub(crate) fn background_command(
    recipe: &SpawnRecipe,
    executable: Option<&std::path::Path>,
) -> Result<std::process::Command, String> {
    let executable = executable
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| recipe.binary.into());
    let args: Vec<String> = recipe.argv().map(str::to_owned).collect();
    let mut cmd = if cfg!(windows) && recipe.windows_shell == WindowsShell::PowerShell {
        let script = format!(
            "{}; exit $LASTEXITCODE",
            format_powershell_command(&executable, &args)
        );
        ensure_windows_command_line_fits(
            WindowsShell::PowerShell,
            &executable,
            &args,
            Some(&script),
        )?;
        let mut cmd = crate::process_util::command_no_window("powershell.exe");
        cmd.args([
            "-NoLogo",
            "-NoProfile",
            "-EncodedCommand",
            &encode_for_powershell(&script),
        ]);
        cmd
    } else if cfg!(windows) && recipe.windows_shell == WindowsShell::Cmd {
        let line = cmd_command_line(&executable, &args, None);
        ensure_cmd_shell_line_fits(&line, &executable)?;
        let mut cmd = crate::process_util::command_no_window("cmd.exe");
        let reference = format!("%{CMD_LINE_ENV}%");
        cmd.args(["/d", "/s", "/c", &reference]);
        cmd.env(CMD_LINE_ENV, line);
        cmd
    } else {
        if cfg!(windows) {
            ensure_windows_command_line_fits(WindowsShell::Direct, &executable, &args, None)?;
        }
        let mut cmd = crate::process_util::command_no_window(&executable);
        cmd.args(args);
        cmd
    };
    // The recipe's own deliberate env is applied by the caller afterwards, so
    // scrubbing here clears only what the launching session contributed.
    strip_claude_session_markers_from_command(&mut cmd);
    if cfg!(unix) {
        if let Some(path) =
            path_with_executable_dir(&executable, std::env::var_os("PATH").as_deref())?
        {
            cmd.env("PATH", path);
        }
    }
    // The guard signals this process's group (`kill(-pid)`). A child that
    // merely inherited our group has no group whose id is its pid, so that
    // signal is ESRCH and cancellation would leave descendants running.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    Ok(cmd)
}

pub(crate) fn background_command_for_runtime(
    recipe: &SpawnRecipe,
    executable: Option<&std::path::Path>,
    env_type: EnvType,
    wsl_distro: Option<&str>,
) -> Result<std::process::Command, String> {
    let executable_override = executable
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| recipe.binary.into());
    let args: Vec<String> = recipe.argv().map(str::to_owned).collect();
    if env_type == EnvType::Wsl && cfg!(windows) {
        let mut cmd = crate::process_util::command_no_window("wsl.exe");
        let default_distro = crate::env::get_default_wsl_distro();
        let mut wsl_args = Vec::new();
        if let Some(distro) = wsl_distro.or(default_distro.as_deref()) {
            wsl_args.extend(["-d".into(), distro.into()]);
        }
        wsl_args.extend([
            "--exec".into(),
            "sh".into(),
            "-lc".into(),
            "export PATH=\"$HOME/.local/bin:$HOME/.npm-global/bin:$PATH\"; exec \"$@\"".into(),
            "buildmesh".into(),
            executable_override.clone(),
        ]);
        wsl_args.extend(args);
        ensure_windows_command_line_fits(WindowsShell::Direct, "wsl.exe", &wsl_args, None)?;
        cmd.args(wsl_args);
        strip_claude_session_markers_from_command(&mut cmd);
        return Ok(cmd);
    }
    if env_type == EnvType::WindowsInterop && !cfg!(windows) {
        let native_args = powershell_native_args(&args);
        let script = format!(
            "{}; exit $LASTEXITCODE",
            format_powershell_command(&executable_override, &native_args)
        );
        ensure_powershell_command_line_fits(&script)?;
        let mut cmd = crate::process_util::command_no_window("powershell.exe");
        cmd.args([
            "-NoLogo",
            "-NoProfile",
            "-EncodedCommand",
            &encode_for_powershell(&script),
        ]);
        strip_claude_session_markers_from_command(&mut cmd);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        return Ok(cmd);
    }
    let host_env = if cfg!(windows) {
        EnvType::Windows
    } else {
        EnvType::Wsl
    };
    if env_type != host_env {
        return Err(format!(
            "model discovery cannot reach a {} harness from this host",
            env_type
        ));
    }
    background_command(recipe, executable)
}

pub fn wrap(
    mut recipe: SpawnRecipe,
    env_type: EnvType,
    wsl_distro: Option<&str>,
    executable_override: Option<&str>,
    spawn_path: &str,
    session_id: i64,
    sandbox: bool,
) -> Result<CommandBuilder, String> {
    recipe
        .base_args
        .extend(std::mem::take(&mut recipe.trailing_args));
    let executable = executable_override.unwrap_or(recipe.binary);
    // Captured before the arms below move `base_args` out of the recipe.
    let windows_shell = recipe.windows_shell;
    // One decision, read by the interop script, the native arm, and the
    // working-directory gate below.
    let mapped = maps_directory_with_pushd(env_type, windows_shell, executable, spawn_path);
    let mut cmd = if env_type == EnvType::WindowsInterop {
        if windows_shell == WindowsShell::Cmd {
            let line = cmd_command_line(executable, &recipe.base_args, Some(spawn_path));
            ensure_cmd_shell_line_fits(&line, executable)?;
            let launch_script =
                format!("& cmd.exe /d /s /c '%{CMD_LINE_ENV}%'; exit $LASTEXITCODE");
            ensure_powershell_command_line_fits(&launch_script)?;
            let mut command = powershell_spawn(env_type, &launch_script, None)?;
            command.env(CMD_LINE_ENV, line);
            if let Ok(distro) = std::env::var("WSL_DISTRO_NAME") {
                command.env("BUILDMESH_WSL_HOST", distro);
            }
            Ok(command)
        } else {
            let native_args = powershell_native_args(&recipe.base_args);
            let script = if mapped {
                // `pushd` already established the directory. Re-issuing
                // `Set-Location` to the UNC form would hand the cmd.exe that runs
                // the shim the very directory cmd refuses.
                format_powershell_command(executable, &native_args)
            } else {
                format!(
                    "Set-Location -LiteralPath {}; {}",
                    ps_single_quote(spawn_path),
                    format_powershell_command(executable, &native_args)
                )
            };
            let launch_script = format!("{script}; exit $LASTEXITCODE");
            ensure_windows_command_line_fits(
                WindowsShell::PowerShell,
                executable,
                &native_args,
                (!mapped).then_some(launch_script.as_str()),
            )?;
            let mut command =
                powershell_spawn(env_type, &launch_script, mapped.then_some(spawn_path))?;
            if let Ok(distro) = std::env::var("WSL_DISTRO_NAME") {
                command.env("BUILDMESH_WSL_HOST", distro);
            }
            Ok(command)
        }
    } else if env_type == EnvType::Wsl && !cfg!(windows) {
        let mut c = CommandBuilder::new(executable);
        c.args(recipe.base_args);
        Ok(c)
    } else if env_type == EnvType::Wsl {
        tracing::info!("spawn_environment: building WSL command via wsl.exe");
        let mut c = CommandBuilder::new("wsl.exe");
        let default_distro = crate::env::get_default_wsl_distro();
        let mut wsl_args = Vec::new();
        if let Some(distro) = wsl_distro.or(default_distro.as_deref()) {
            wsl_args.extend(["-d".into(), distro.into()]);
        }
        // Use the same login environment as discovery. Positional parameters
        // preserve arbitrary prompts without evaluating them as shell code.
        wsl_args.extend([
            "--cd".into(),
            spawn_path.into(),
            "--exec".into(),
            "sh".into(),
            "-lc".into(),
            "export PATH=\"$HOME/.local/bin:$HOME/.npm-global/bin:$PATH\"; exec \"$@\"".into(),
            "buildmesh".into(),
            executable.into(),
        ]);
        wsl_args.extend(recipe.base_args);
        if cfg!(windows) {
            ensure_windows_command_line_fits(WindowsShell::Direct, "wsl.exe", &wsl_args, None)?;
        }
        c.args(wsl_args);
        Ok(c)
    } else if cfg!(target_os = "macos") {
        // macOS Seatbelt sandbox (issue #497). When the Mesh has the sandbox
        // toggle on AND the developer gate is open, launch the agent through
        // `sandbox-exec -f <profile>` so it can only read/write the worktree
        // (see `agent::sandbox`).
        //
        // Writing the profile is the only fallible step, and this path **fails
        // closed** (#2034): a requested sandbox that cannot be set up must not
        // quietly become an unsandboxed launch. The caller turns this `Err`
        // into a spawn error the user sees, which is the only outcome that
        // keeps "sandboxed" and "sandboxing was requested" the same statement.
        if crate::sandbox::sandbox_requested(sandbox) {
            // `executable`, not `recipe.binary`: every other branch above runs
            // the resolved override, and passing the raw recipe name here
            // would confine and launch a *different* program than the one
            // routing selected. Identical when no override is present.
            crate::agent::sandbox::seatbelt_command(
                executable,
                &recipe.base_args,
                spawn_path,
                session_id,
            )
            .inspect(|_| {
                tracing::info!(
                    "spawn_environment: building sandboxed macOS command (sandbox-exec) for {}",
                    executable
                );
            })
            .map_err(|e| {
                tracing::error!(
                    "spawn_environment: failed to write Seatbelt profile for session {} ({}); \
                     refusing to launch {} unsandboxed",
                    session_id,
                    e,
                    recipe.binary
                );
                crate::agent::sandbox::setup_failure_message(session_id, recipe.binary, &e)
            })
        } else {
            tracing::info!(
                "spawn_environment: building macOS command for {}",
                executable
            );
            let mut c = CommandBuilder::new(executable);
            c.args(recipe.base_args);
            Ok(c)
        }
    } else {
        Ok(match recipe.windows_shell {
            WindowsShell::PowerShell => {
                tracing::info!(
                    "spawn_environment: building Windows powershell.exe for {}",
                    executable
                );
                // Build a PowerShell script that calls the binary with each arg
                // single-quoted, then Base64/UTF-16LE encode it for
                // -EncodedCommand. Quoting matters: multi-line prefill text
                // (e.g. handover prefills containing `1. ...` numbered lists or
                // backticks) would otherwise be parsed as separate PowerShell
                // statements after newline boundaries.
                let cmd_str = format_powershell_command(executable, &recipe.base_args);
                if cfg!(windows) {
                    ensure_windows_command_line_fits(
                        windows_shell,
                        executable,
                        &recipe.base_args,
                        (!mapped).then_some(cmd_str.as_str()),
                    )?;
                }
                powershell_spawn(env_type, &cmd_str, mapped.then_some(spawn_path))?
            }
            WindowsShell::Cmd => {
                tracing::info!(
                    "spawn_environment: building Windows cmd.exe /d /s /c for {}",
                    executable
                );
                let line = cmd_command_line(
                    executable,
                    &recipe.base_args,
                    is_unc_path(spawn_path).then_some(spawn_path),
                );
                ensure_cmd_shell_line_fits(&line, executable)?;
                let reference = format!("%{CMD_LINE_ENV}%");
                let mut c = CommandBuilder::new("cmd.exe");
                c.args(["/d", "/s", "/c", &reference]);
                c.env(CMD_LINE_ENV, line);
                c
            }
            WindowsShell::Direct => {
                tracing::info!(
                    "spawn_environment: building direct Windows spawn for {}",
                    executable
                );
                if cfg!(windows) {
                    ensure_windows_command_line_fits(
                        windows_shell,
                        executable,
                        &recipe.base_args,
                        None,
                    )?;
                }
                let mut c = CommandBuilder::new(executable);
                c.args(recipe.base_args);
                c
            }
        })
    }?;

    // A mapped spawn hands cmd.exe the very directory cmd refuses, which makes
    // it print "UNC paths are not supported. Defaulting to Windows directory."
    // and continue in `C:\Windows` — so the agent would look broken while
    // quietly working. It must not also receive it as a current directory.
    //
    // Every other spawn keeps the working directory it has always had, which
    // is not optional for several arms: `Direct` never establishes a
    // location, and a PowerShell spawn of a native executable or bare stem
    // neither `pushd`s nor `Set-Location`s. Suppressing the cwd for all of
    // them would make portable-pty fall back to `USERPROFILE` and open those
    // agents in the home folder.
    if !maps_directory_with_pushd(env_type, windows_shell, executable, spawn_path) {
        if (cfg!(windows) && env_type == EnvType::Wsl) || env_type == EnvType::WindowsInterop {
            cmd.cwd(crate::env::to_host_path(spawn_path));
        } else {
            cmd.cwd(spawn_path);
        }
    }
    if crate::env::is_wsl_host() && env_type != EnvType::WindowsInterop {
        if let Some(path) = crate::agent::detection::native_wsl_path() {
            cmd.env("PATH", path);
        }
    }
    // Use the command's PATH so a native WSL launch retains its detected
    // environment. Host directories must not cross into a Windows runtime.
    if cfg!(unix) && env_type != EnvType::WindowsInterop {
        if let Some(path) = path_with_executable_dir(executable, cmd.get_env("PATH"))? {
            cmd.env("PATH", path);
        }
    }
    cmd.env("BUILDMESH_SESSION_ID", session_id.to_string());
    cmd.env(
        "BUILDMESH_PORT",
        crate::http_server::current_http_port().to_string(),
    );
    // Issue #1366 round-2 fix: the runtime hook token is minted
    // lazily by the Grok adapter's `provision_attention_hooks`
    // BEFORE `wrap()` runs (the orchestrator orders: provision →
    // spawn). If the token has been minted AND we are spawning a
    // descendant of that runtime, propagate it as
    // `BUILDMESH_HOOK_TOKEN` so the Grok command hook can expand it
    // into the callback request. Gated on
    // `Some(token)` so non-Grok agents never see the variable
    // (preserves the round-1 fix: Claude / Codex / AGY POST URLs
    // carry no `?token=` and the route's per-provider gate
    // recognises them as legitimate).
    if let Some(token) = crate::agent::runtime_hook_token() {
        cmd.env("BUILDMESH_HOOK_TOKEN", token);
    }
    pty::strip_git_env_vars(&mut cmd);
    // Issue #2136: a Buildmesh launched from inside a Claude Code session
    // hands that session's markers to every agent it spawns, and an inherited
    // `CLAUDE_CODE_CHILD_SESSION` turns the agent's transcript off — which
    // silently parks every downstream transcript reader. Runs before the
    // harness environment policy, so a value Buildmesh sets on purpose is
    // layered back on afterwards.
    strip_claude_session_markers(&mut cmd);
    pty::apply_interactive_tty_env(&mut cmd);

    Ok(cmd)
}

/// Carry command-defined and adapter-declared environment variables across a
/// WSL boundary. The adapter owns the inherited-variable declaration; this
/// module owns the platform-specific `WSLENV` representation.
pub(crate) fn apply_wsl_env(
    cmd: &mut CommandBuilder,
    env_type: EnvType,
    command_variables: &[&str],
    inherited_variables: &[&str],
) {
    if !matches!(env_type, EnvType::Wsl | EnvType::WindowsInterop) {
        return;
    }
    let direction = if env_type == EnvType::WindowsInterop {
        "/w"
    } else {
        "/u"
    };
    let mut wslenv = std::env::var("WSLENV").unwrap_or_default();
    // `wrap` installs these callback values on the outer `wsl.exe` command.
    // They must also be listed in WSLENV or the guest hook process cannot see
    // the port/session that identifies its attention callback (issue #1366).
    //
    for key in ["BUILDMESH_PORT", "BUILDMESH_SESSION_ID"] {
        set_wslenv_direction(&mut wslenv, key, direction);
    }
    if cmd.get_env("BUILDMESH_HOOK_TOKEN").is_some() {
        set_wslenv_direction(&mut wslenv, "BUILDMESH_HOOK_TOKEN", direction);
    }
    for key in command_variables {
        set_wslenv_direction(&mut wslenv, key, direction);
    }
    for key in inherited_variables {
        if std::env::var_os(key).is_some() {
            set_wslenv_direction(&mut wslenv, key, direction);
        }
    }
    if env_type == EnvType::WindowsInterop {
        set_wslenv_direction(&mut wslenv, "BUILDMESH_WSL_HOST", direction);
    }
    if !wslenv.is_empty() {
        cmd.env("WSLENV", wslenv);
    }
}

fn set_wslenv_direction(wslenv: &mut String, key: &str, direction: &str) {
    let flags = wslenv
        .split(':')
        .find(|part| part.split('/').next() == Some(key))
        .and_then(|entry| entry.split_once('/'))
        .map(|(_, flags)| flags.replace(['u', 'w'], ""))
        .unwrap_or_default();
    let mut entries: Vec<_> = wslenv
        .split(':')
        .filter(|entry| !entry.is_empty() && entry.split('/').next() != Some(key))
        .map(str::to_string)
        .collect();
    entries.push(format!(
        "{key}/{flags}{}",
        direction.trim_start_matches('/')
    ));
    *wslenv = entries.join(":");
}

/// Append a WSLENV entry by base name, preserving any existing suffix flags.
pub(crate) fn append_to_wslenv(wslenv: &mut String, key: &str, suffix: &str) {
    if wslenv
        .split(':')
        .any(|part| part.split('/').next() == Some(key))
    {
        return;
    }
    let entry = format!("{key}{suffix}");
    if wslenv.is_empty() {
        wslenv.push_str(&entry);
    } else {
        wslenv.push(':');
        wslenv.push_str(&entry);
    }
}

#[cfg(test)]
#[path = "spawn_environment_tests.rs"]
mod tests;
