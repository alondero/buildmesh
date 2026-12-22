//! Startup auto-detection of installed agent harnesses (PRD #534 / issue #536).
//!
//! On launch we scan the system `PATH` -- plus the npm prefix bins,
//! user-managed shell bin dirs (`~/.local/bin`, Homebrew, Node manager shims)
//! and a few standard config dirs -- for the CLI binaries that back our
//! harnesses, and turn each *present* tool into a dynamic [`HarnessProfile`].
//! Only detected tools become profiles, so an absent tool (e.g. Codex on a
//! machine that never installed it) never clutters the launch menu. Each
//! binary-found profile records its resolved absolute path
//! (`HarnessProfile::executable`) so a GUI-launched app spawns the same path
//! discovery found, instead of a bare stem on a restricted process `PATH`.
//!
//! The scan is a dep-free, in-process `stat` sweep — no `which`/`where`
//! subprocess and no new crates — so its startup cost is a few hundred cached
//! metadata lookups (typically a couple of milliseconds). The pure
//! [`detect_profiles`] takes its filesystem probe as a closure so the
//! present-vs-absent logic is unit-testable without touching the real disk
//! (issue #536 AC5).

use crate::preferences::HarnessProfile;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// A harness whose presence we can sniff at startup.
struct Detectable {
    /// Profile id written to `preferences.json` and the DB `provider` column.
    id: &'static str,
    /// Menu label shown in the launch dropdown.
    name: &'static str,
    /// Backing legacy [`crate::models::Provider`] id, resolved at spawn time by
    /// [`crate::preferences::resolve_harness_provider`].
    harness: &'static str,
    /// Binary stems to look for on `PATH` (platform extensions appended).
    binaries: &'static [&'static str],
    /// A versioned tool is withheld until the deferred probe applies its compatibility rule.
    major_version: Option<u64>,
    /// Home-relative config dirs that also count as "installed" — a tool whose
    /// binary isn't on `PATH` but whose config dir exists is still offered, so a
    /// shell-function or alias install still surfaces.
    config_dirs: &'static [&'static str],
}

const CONFIG_CORROBORATED: &[&str] = &["dsh", "agy"];

/// The tools we auto-detect. Claude Code backs the `anthropic` harness; the
/// others map id-to-id onto their legacy [`crate::models::Provider`]. MiniMax
/// is a `claude`-with-env redirect (no binary of its own), so it's configured
/// manually rather than detected (PRD #534: custom compatible profiles are out
/// of scope for V1 auto-detection). Kimi Code (wayfinder #918) IS a native
/// binary on PATH as `kimi` and ships `~/.kimi/` for config — both count as
/// "installed" so a shell-function or alias install still surfaces.
const DETECTABLE: &[Detectable] = &[
    Detectable {
        id: "muse",
        name: "Meta Muse",
        harness: "muse",
        binaries: &["muse"],
        major_version: None,
        config_dirs: &[],
    },
    Detectable {
        id: "claude",
        name: "Claude Code",
        harness: "anthropic",
        binaries: &["claude"],
        major_version: None,
        config_dirs: &[".claude"],
    },
    Detectable {
        id: "codex",
        name: "Codex",
        harness: "codex",
        binaries: &["codex"],
        major_version: None,
        config_dirs: &[".codex"],
    },
    Detectable {
        id: "cursor",
        name: "Cursor Agent",
        harness: "cursor",
        // No bare "agent" stem: it false-positived against unrelated PATH
        // binaries of that name (e.g. Grok's agent.exe) and offered Cursor
        // on machines without it. Alias installs are still caught via .cursor.
        binaries: &["cursor-agent"],
        major_version: None,
        config_dirs: &[".cursor"],
    },
    Detectable {
        id: "agy",
        name: "Antigravity",
        harness: "agy",
        binaries: &["agy"],
        // Antigravity-only signals — issue #1287. `.gemini/antigravity-cli/`
        // is the CLI's canonical home (conversations, brain, log, bin);
        // `.antigravity/` is the IDE fork's home (extensions/, argv.json);
        // `.antigravitycli/` is the symlink layer some installs use to
        // mirror config under a shorter name. Deliberately NOT `.gemini/`:
        // that directory is shared with Google Gemini CLI (oauth_creds,
        // google_accounts, settings), so a bare `.gemini` entry would
        // false-positive Antigravity onto machines with only Gemini CLI
        // installed — the same class of bug the cursor-agent stem note
        // above documents.
        major_version: None,
        config_dirs: &[".gemini/antigravity-cli", ".antigravity", ".antigravitycli"],
    },
    Detectable {
        id: "opencode2",
        name: "OpenCode",
        harness: "opencode2",
        // The npm V2 CLI ships this alias alongside the shared command. Prefer
        // it so an earlier V1 installation does not hide V2 during discovery.
        binaries: &["opencode2", "opencode"],
        major_version: Some(2),
        config_dirs: &[],
    },
    Detectable {
        id: "cline",
        name: "Cline",
        harness: "cline",
        // `cline` is a real executable on PATH on macOS/Linux, and the npm
        // `cline.cmd` shim resolves on Windows via `PATHEXT` + the npm prefix
        // directories `standard_npm_bin_dirs` adds. `~/.cline` is Cline's
        // config root (`--config` overrides it), so a shell-function / alias
        // install that exposes only the config directory still counts as
        // installed — mirrors `.claude` / `.kimi` / `.mcode`.
        binaries: &["cline"],
        major_version: None,
        config_dirs: &[".cline"],
    },
    Detectable {
        id: "grok",
        name: "Grok Code",
        harness: "grok",
        binaries: &["grok"],
        major_version: None,
        config_dirs: &[".grok"],
    },
    Detectable {
        id: "kimi",
        name: "Kimi Code",
        harness: "kimi",
        binaries: &["kimi"],
        major_version: None,
        config_dirs: &[".kimi"],
    },
    Detectable {
        id: "mcode",
        name: "MiniMax Code",
        harness: "mcode",
        binaries: &["mcode"],
        major_version: None,
        config_dirs: &[".mcode", ".minimax-code"],
    },
    Detectable {
        id: "dsh",
        name: "DeepSeek Harness",
        harness: "dsh",
        binaries: &["dsh"],
        major_version: None,
        config_dirs: &[".dsh", ".deepseek-harness"],
    },
    Detectable {
        id: "commandcode",
        name: "Command Code",
        harness: "commandcode",
        #[cfg(windows)]
        binaries: &["cmdc"],
        #[cfg(not(windows))]
        binaries: &["cmd"],
        major_version: None,
        config_dirs: &[".commandcode"],
    },
    Detectable {
        id: "freebuff",
        name: "Freebuff",
        harness: "freebuff",
        binaries: &["freebuff"],
        // Freebuff (issue #1437) is an interactive AI coding agent CLI built on
        // Codebuff. Global npm installs place `freebuff` (or `freebuff.cmd` on
        // Windows) in the npm prefix bin, while its configuration and upstream
        // state live in `~/.config/manicode/`. Either signal counts as installed.
        major_version: None,
        config_dirs: &[".config/manicode"],
    },
    Detectable {
        id: "perch",
        name: "Perch",
        harness: "perch",
        binaries: &["perch"],
        // perchai-cli keeps auth, threads, and settings under `~/.perch`.
        major_version: None,
        config_dirs: &[".perch"],
    },
    Detectable {
        id: "devin",
        name: "Devin",
        harness: "devin",
        binaries: &["devin"],
        major_version: None,
        config_dirs: &[],
    },
    Detectable {
        id: "claude-cloud",
        name: "Claude Cloud",
        harness: "claude-cloud",
        binaries: &["claude"],
        major_version: None,
        config_dirs: &[],
    },
];

/// Harnesses whose WSL cross-runtime probes are deliberately disabled. Cline
/// is a native Windows / macOS / Linux target in this slice — WSL behaviour is
/// undocumented and untested (issue #1773) — so neither the guest-side probe
/// nor the Windows-from-WSL probe may conjure a WSL profile for it.
const WSL_EXCLUDED: &[&str] = &["cline"];

/// True for a harness the WSL cross-runtime probes should skip.
fn wsl_probed(tool: &Detectable) -> bool {
    tool.major_version.is_none() && !WSL_EXCLUDED.contains(&tool.id)
}

/// First `path_dirs` entry holding `binary` (plus any of `exts`), or `None`.
/// `exts` always includes the empty string (the exact stem, e.g. a `claude`
/// shell script); on Windows it also carries the `PATHEXT` entries.
///
/// The returned absolute path is what a GUI-launched app (Finder/Dock on
/// macOS, Start Menu on Windows) must spawn: its process `PATH` omits the
/// user-managed directories a terminal login shell adds, so a bare stem
/// would fail at spawn time even though detection found it. Callers record
/// this path on the profile (`HarnessProfile::executable`) and the spawn
/// path prefers it over the bare stem.
///
/// On Windows an extensionless match for a bare stem is skipped: global npm
/// installs leave an unrunnable POSIX shell script beside the real shim, and
/// neither PowerShell (`& '...\npm\codex'`) nor `CreateProcess` can
/// execute it. Only the listed executable extensions (`PATHEXT` in
/// production) are consulted unless the stem already names an explicit
/// extension (e.g. the `claude.exe` recipe on Windows). A list of exactly
/// `[""]` -- the Unix rule and the unit-test seam -- still matches exact
/// names, so platform-agnostic tests keep their meaning on every runner.
fn resolve_binary_on_path(
    binary: &str,
    path_dirs: &[PathBuf],
    exts: &[&str],
    exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let bare_stem = Path::new(binary).extension().is_none();
    let skip_bare = cfg!(windows) && bare_stem && exts.iter().any(|ext| !ext.is_empty());
    path_dirs.iter().find_map(|dir| {
        exts.iter()
            .filter(|ext| !skip_bare || !ext.is_empty())
            .find_map(|ext| {
                let candidate = dir.join(format!("{binary}{ext}"));
                exists(&candidate).then_some(candidate)
            })
    })
}

/// Pure detection over injected inputs — the unit-test seam (issue #536 AC5).
///
/// A harness is detected when any of its binary stems is found on `PATH`, or
/// when one of its home-relative config dirs exists. `exists` is the filesystem
/// probe (real `Path::exists` in production, a fake in tests). When a binary
/// stem is found, its resolved absolute path is recorded on the profile's
/// `executable` so the spawn path need not re-derive it; config-dir-only
/// detections keep `executable: None` and the spawn re-resolves the stem.
/// Versioned tools are candidates here; the startup publisher withholds them
/// until the deferred native version probe applies the launch-compatibility rule.
pub fn detect_profiles(
    path_dirs: &[PathBuf],
    exts: &[&str],
    home: Option<&Path>,
    exists: &dyn Fn(&Path) -> bool,
) -> Vec<HarnessProfile> {
    DETECTABLE
        .iter()
        .filter_map(|d| {
            let has_config = home.is_some_and(|h| d.config_dirs.iter().any(|c| exists(&h.join(c))));
            let executable = d
                .binaries
                .iter()
                .find_map(|b| resolve_binary_on_path(b, path_dirs, exts, exists))
                .filter(|_| has_config || !CONFIG_CORROBORATED.contains(&d.id));
            (executable.is_some() || has_config).then(|| HarnessProfile {
                id: d.id.to_string(),
                name: d.name.to_string(),
                harness: d.harness.to_string(),
                runtime: None,
                wsl_distro: None,
                executable,
            })
        })
        .collect()
}

/// Binary-name extensions to try for a bare stem. Always includes `""` (the
/// exact name). On Windows we add each `PATHEXT` entry (e.g. `.EXE`, `.CMD`) so
/// `claude.exe` / `opencode.cmd` resolve — the same rule `where`/`which` apply.
/// The filesystem is case-insensitive there, so the original casing is fine.
fn path_exts() -> Vec<String> {
    let mut exts = vec![String::new()];
    if cfg!(windows) {
        match std::env::var("PATHEXT") {
            Ok(pe) if !pe.trim().is_empty() => exts.extend(
                pe.split(';')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            ),
            _ => exts.extend(
                [".EXE", ".CMD", ".BAT", ".COM"]
                    .iter()
                    .map(|s| s.to_string()),
            ),
        }
    }
    exts
}

/// The user's home directory, mirroring [`crate::agent::provider::provider_conf`]'s
/// `USERPROFILE`-then-`HOME` resolution (avoids pulling in the `dirs` crate).
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Standard global npm prefix bin locations to probe even if missing from PATH
/// (e.g. when PATH was stripped or user did not configure npm prefix in PATH).
fn standard_npm_bin_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
    }
    if let Some(home) = home {
        dirs.push(home.join(".npm-global").join("bin"));
        dirs.push(home.join(".npm").join("bin"));
        dirs.push(home.join("AppData").join("Roaming").join("npm"));
    }
    dirs
}

/// User-managed binary directories a terminal login shell sees but a
/// GUI-launched app (Finder/Dock on macOS, Start Menu on Windows) typically
/// does not. The interactive shell on the reporter's Mac carried
/// `~/.local/bin` and a Node manager shim dir while the GUI process PATH was
/// empty; a harness installed in one of these locations is picker-visible
/// (via its config dir) yet unspawnable by bare stem.
fn supplemental_user_bin_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = home {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
        dirs.push(home.join(".volta").join("bin"));
    }
    if cfg!(windows) {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
        {
            dirs.push(local_app_data.join("devin").join("cli").join("bin"));
        } else if let Some(home) = home {
            dirs.push(
                home.join("AppData")
                    .join("Local")
                    .join("devin")
                    .join("cli")
                    .join("bin"),
            );
        }
    }
    if cfg!(not(windows)) {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    dirs
}

/// Active Node version-manager shims under `~/.nvm/versions/node/*/bin`. The
/// version directory name is release-dependent, so every present `*/bin` is
/// probed rather than a single fixed path. Filesystem errors (missing dir,
/// unreadable entries) yield no entries -- detection simply falls back to the
/// remaining search path. Entries are sorted newest-version-first:
/// `read_dir` order is filesystem-dependent, and an unsorted traversal
/// would resolve non-deterministically when several Node versions carry
/// different global CLIs.
fn nvm_bin_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let Some(home) = home else { return Vec::new() };
    let versions = home.join(".nvm").join("versions").join("node");
    let Ok(entries) = std::fs::read_dir(&versions) else {
        return Vec::new();
    };
    let mut bins: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path().join("bin"))
        .filter(|bin| bin.is_dir())
        .collect();
    bins.sort_by_key(|b| std::cmp::Reverse(nvm_version_key(b)));
    bins
}

/// Numeric sort key for an NVM `.../node/<version>/bin` path, parsed from
/// the `v<major>.<minor>.<patch>` directory name. Unparseable names key as
/// `0.0.0` and sink behind every real release.
fn nvm_version_key(bin: &Path) -> (u64, u64, u64) {
    let version = bin
        .parent()
        .and_then(|dir| dir.file_name())
        .map(|name| name.to_string_lossy());
    let mut parts = version
        .as_deref()
        .unwrap_or_default()
        .trim_start_matches('v')
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

/// Full executable search path: the process `PATH` plus every supplemental
/// location detection probes. Shared by [`detect_installed_profiles`] and
/// [`resolve_spawn_binary`] so discovery and spawning resolve the same stem
/// to the same absolute path.
fn enriched_search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let home = home_dir();
    for extra in standard_npm_bin_dirs(home.as_deref())
        .into_iter()
        .chain(supplemental_user_bin_dirs(home.as_deref()))
        .chain(nvm_bin_dirs(home.as_deref()))
    {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs
}

/// Resolve `binary` to an absolute path through the enriched search path
/// (process `PATH` + npm prefix bins + user-managed bin dirs + NVM shims).
///
/// Spawn-time counterpart to detection: when a profile carries no resolved
/// `executable` (config-dir-only install, custom profile, or a binary that
/// appeared after startup), the spawn path calls this instead of relying on
/// the GUI process `PATH` alone. Returns `None` when the stem is not found,
/// in which case the caller keeps the bare stem so the spawn error names the
/// missing CLI rather than failing earlier with a different message.
///
/// Cline's `CLINE_BIN_PATH` override and `%APPDATA%` node_modules walk are
/// honoured first, mirroring [`detect_installed_profiles`].
pub fn resolve_spawn_binary(binary: &str) -> Option<PathBuf> {
    if binary == "cline" {
        if let Some(resolved) = crate::agent::provider::adapters::cline::resolve_install(
            std::env::var("CLINE_BIN_PATH").ok().as_deref(),
            std::env::var_os("APPDATA").map(PathBuf::from).as_deref(),
            &|path| path.exists(),
        ) {
            return Some(resolved);
        }
    }
    let exts = path_exts();
    let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
    resolve_binary_on_path(binary, &enriched_search_dirs(), &ext_refs, &|p| p.exists())
}

/// Resolve the first found stem in `binaries` through [`resolve_spawn_binary`].
pub fn resolve_spawn_executable(binaries: &[&str]) -> Option<PathBuf> {
    binaries.iter().find_map(|b| resolve_spawn_binary(b))
}

/// Real-filesystem entry point: scan `PATH`/`PATHEXT`, standard npm bin locations,
/// and the home config dirs for installed harnesses. Called once at startup from
/// `lib.rs` `setup()`.
pub fn detect_installed_profiles() -> Vec<HarnessProfile> {
    let mut path_dirs = enriched_search_dirs();
    let home = home_dir();
    let exts = path_exts();
    let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
    // npm's Windows prefix also contains extensionless POSIX shims. They
    // belong to the Windows installation, not an independent Linux install.
    // The window-stem check walks every `DETECTABLE` harness — the WSL
    // *guest probe* may skip harnesses in `WSL_EXCLUDED` (issue #1773), but a
    // directory containing a `<harness>.cmd` shim is **still a Windows npm
    // prefix** regardless of whether we plan to probe the guest for that
    // harness, and must still be stripped from `path_dirs` before they
    // reach the guest's PATH. Filtering on `wsl_probed(tool)` here was an
    // inversion that let Windows-npm dirs slip through for `WSL_EXCLUDED`
    // harnesses.
    if crate::env::is_wsl_host() {
        path_dirs.retain(|dir| {
            !DETECTABLE
                .iter()
                .any(|tool| dir.join(format!("{}.cmd", tool.binaries[0])).is_file())
        });
        if let Ok(path) = std::env::join_paths(&path_dirs) {
            let _ = NATIVE_WSL_PATH.set(path);
        }
    }
    let (mut executable_profiles, mut profiles) =
        installed_and_executable_profiles(&path_dirs, &ext_refs, home.as_deref(), &|p| p.exists());
    // Cline (issue #1773): its Windows install can live entirely off `PATH` —
    // the npm shim under `%APPDATA%\npm` and the direct platform binary under
    // `node_modules\@cline\cli-windows-x64\bin`. The stem sweep above already
    // finds the shim when the npm prefix is on the search path; this explicit
    // probe honours the documented resolver order (`CLINE_BIN_PATH` first) and
    // the `node_modules` walk for installs that sweep misses.
    let cline_install = crate::agent::provider::adapters::cline::resolve_install(
        std::env::var("CLINE_BIN_PATH").ok().as_deref(),
        std::env::var_os("APPDATA").map(PathBuf::from).as_deref(),
        &|path| path.exists(),
    );
    if let Some(cline_path) = cline_install {
        for list in [&mut profiles, &mut executable_profiles] {
            apply_resolved_cline_executable(list, &cline_path);
        }
    }
    if cfg!(windows) {
        // Explicit Windows entries also work in WSL-backed meshes. Keep the
        // legacy entries so existing node identities retain their semantics.
        let native = profiles
            .iter()
            .map(|p| runtime_profile(p, crate::models::EnvType::Windows));
        profiles.extend(native.collect::<Vec<_>>());
        profiles.extend(detect_wsl_profiles());
    }
    if crate::env::is_wsl_host() {
        profiles.extend(detect_windows_from_wsl());
    }
    // No subprocess in setup's stat sweep. Versioned candidates are published
    // only after a bounded worker probe applies the launch-compatibility rule.
    profiles.retain(|p| version_requirement(&p.harness).is_none());
    let _ = CURRENT_EXECUTABLES.set(
        executable_profiles
            .iter()
            .map(|profile| profile.id.clone())
            .collect(),
    );
    observe_installations(profiles.iter().map(|profile| profile.id.clone()).collect());
    profiles
}

fn installed_and_executable_profiles(
    path_dirs: &[PathBuf],
    exts: &[&str],
    home: Option<&Path>,
    exists: &dyn Fn(&Path) -> bool,
) -> (Vec<HarnessProfile>, Vec<HarnessProfile>) {
    let installed = detect_profiles(path_dirs, exts, home, exists);
    let executables = installed
        .iter()
        .filter(|profile| profile.executable.is_some())
        .cloned()
        .collect();
    (executables, installed)
}

/// Start only after the synchronous preferences merge has finished. This worker
/// caches probes per resolved executable, including the runtime mirror rows.
pub(crate) fn start_versioned_detection(on_change: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || {
        let dirs = enriched_search_dirs();
        let exts = path_exts();
        let refs: Vec<_> = exts.iter().map(String::as_str).collect();
        let mut versioned = detect_profiles(&dirs, &refs, None, &|p| p.exists());
        versioned.retain(|p| version_requirement(&p.harness).is_some());
        if cfg!(windows) {
            let mirrors: Vec<_> = versioned
                .iter()
                .map(|p| runtime_profile(p, crate::models::EnvType::Windows))
                .collect();
            versioned.extend(mirrors);
        }
        // Capture the saved profiles before the slow probe. Publication compares
        // them under the preferences update lock, so a newer pin cannot be lost.
        let baseline = match crate::preferences::load() {
            Ok(prefs) => prefs.harness_profiles,
            Err(error) => {
                tracing::warn!("Versioned detection preferences failed: {error}");
                return;
            }
        };
        let mut saved: Vec<_> = baseline
            .iter()
            .filter(|p| {
                version_requirement(&p.harness).is_some()
                    && !matches!(
                        p.runtime,
                        Some(crate::models::EnvType::Wsl | crate::models::EnvType::WindowsInterop)
                    )
                    && p.executable.is_some()
            })
            .cloned()
            .collect();
        saved.extend(versioned);
        let confirmed = confirm_versions(saved, &|path| {
            crate::agent::provider::adapters::opencode_version::probe(path)
        });
        if confirmed.is_empty() {
            return;
        }
        let mut admitted = Vec::new();
        if let Err(error) = crate::preferences::update(|prefs| {
            admitted = merge_confirmed_versions(&baseline, &mut prefs.harness_profiles, confirmed);
        }) {
            tracing::warn!("Versioned harness detection merge failed: {error}");
            return;
        }
        publish_versioned_profiles(admitted, on_change);
    });
}

fn publish_versioned_profiles(profiles: Vec<HarnessProfile>, on_change: impl FnOnce()) {
    let before = detection_snapshot();
    let mut installed = before.installed;
    installed.extend(profiles.into_iter().map(|p| p.id));
    let after = observe_installations(installed);
    if after.epoch != before.epoch {
        on_change();
    }
}

fn merge_confirmed_versions(
    baseline: &[HarnessProfile],
    current: &mut Vec<HarnessProfile>,
    confirmed: Vec<HarnessProfile>,
) -> Vec<HarnessProfile> {
    let mut admitted = Vec::new();
    for profile in confirmed {
        let before = baseline.iter().find(|p| p.id == profile.id);
        let now = current.iter().find(|p| p.id == profile.id);
        if before != now {
            continue;
        }
        if let Some(existing) = current.iter_mut().find(|p| p.id == profile.id) {
            existing.executable = profile.executable;
            admitted.push(existing.clone());
        } else {
            current.push(profile.clone());
            admitted.push(profile);
        }
    }
    admitted
}

fn version_requirement(harness: &str) -> Option<u64> {
    let harness = crate::agent::harness_catalog::harness_adapter_id(harness);
    DETECTABLE
        .iter()
        .find(|d| d.harness == harness)?
        .major_version
}

fn confirm_versions(
    profiles: Vec<HarnessProfile>,
    probe: &dyn Fn(&Path) -> Option<u64>,
) -> Vec<HarnessProfile> {
    let mut cache = std::collections::HashMap::new();
    let mut confirmed_ids = HashSet::new();
    profiles
        .into_iter()
        .filter(|p| {
            let Some(path) = p.executable.as_deref() else {
                return false;
            };
            let major = cache
                .entry(path.to_path_buf())
                .or_insert_with(|| probe(path));
            version_requirement(&p.harness).is_some_and(|expected| {
                crate::agent::provider::adapters::opencode_version::accepts_major(*major, expected)
            }) && confirmed_ids.insert(p.id.clone())
        })
        .collect()
}

static NATIVE_WSL_PATH: std::sync::OnceLock<std::ffi::OsString> = std::sync::OnceLock::new();

pub(crate) fn native_wsl_path() -> Option<&'static std::ffi::OsStr> {
    NATIVE_WSL_PATH.get().map(|path| path.as_os_str())
}

static CURRENT_EXECUTABLES: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();

/// A point-in-time view of the harnesses detection has observed installed
/// (issue #2532).
///
/// The Spawn Menu memo keys on `epoch`, so a probe that observes a different
/// set invalidates the memo without waiting for the TTL. The epoch only moves
/// forward: it moves on the first observation, and afterwards only when the
/// observed set actually changes — a repeated probe of the same set leaves it
/// alone.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct DetectionSnapshot {
    /// The Harness Profile ids detection observed as installed.
    pub installed: HashSet<String>,
    /// Bumped whenever a probe observes a set different from the published one.
    pub epoch: u64,
}

impl DetectionSnapshot {
    /// True when a probe has published an observation.
    ///
    /// Before the first probe the installed set is *unknown*, not empty — a
    /// caller must not filter by it, or the automatic harnesses would vanish
    /// from the menu.
    pub(crate) fn observed(&self) -> bool {
        self.epoch > 0
    }

    pub(crate) fn permits_versioned_profile(&self, profile: &HarnessProfile) -> bool {
        version_requirement(&profile.harness).is_none()
            || !self.observed()
            || self.installed.contains(&profile.id)
    }
}

/// The published detection state.
#[derive(Default)]
struct DetectionState {
    installed: HashSet<String>,
    epoch: u64,
    /// Whether a probe has published an observation at all.
    ///
    /// Separate from the epoch, because the first observation can be an
    /// *empty* set — a probe that found no installed harness is still an
    /// observation, and the menu must filter the automatic profiles out
    /// rather than treat the set as unknown.
    observed: bool,
}

// Global in production (one detection pass per process); per-test-thread in
// tests, so one test's published observation stays out of another's menu —
// the same split `agent::provider_menu` uses for its derived-menu memo.
#[cfg(not(test))]
static DETECTION_STATE: once_cell::sync::Lazy<std::sync::Mutex<DetectionState>> =
    once_cell::sync::Lazy::new(|| std::sync::Mutex::new(DetectionState::default()));

#[cfg(test)]
// allow-test-in-production: the published detection state is per-test-thread, so one
// test's observation stays out of another's menu.
thread_local! {
    static DETECTION_STATE: std::cell::RefCell<DetectionState> =
        std::cell::RefCell::new(DetectionState::default());
}

fn with_detection_state<R>(f: impl FnOnce(&mut DetectionState) -> R) -> R {
    #[cfg(not(test))]
    let result = {
        let mut guard = DETECTION_STATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        f(&mut guard)
    };
    #[cfg(test)]
    // allow-test-in-production: the per-test-thread state is what keeps one test's
    // published observation out of another's menu.
    let result = DETECTION_STATE.with(|cell| f(&mut cell.borrow_mut()));
    result
}

/// Publish a probe observation and return the resulting snapshot.
///
/// The epoch moves on the **first** observation and on a later one that
/// observed a different set — the guard below is the whole rule — so a
/// reader keyed on the epoch re-derives on a real change rather than on a
/// timer. Re-publishing the same set leaves the epoch alone.
///
/// The first observation moves it even when the set is empty: a probe
/// that found no installed harness has established that the set is *empty*,
/// not that it is unknown, and the menu filters the automatic profiles out
/// either way.
pub(crate) fn observe_installations(installed: HashSet<String>) -> DetectionSnapshot {
    with_detection_state(|state| {
        if !state.observed || state.installed != installed {
            state.installed = installed;
            state.epoch += 1;
            state.observed = true;
        }
        DetectionSnapshot {
            installed: state.installed.clone(),
            epoch: state.epoch,
        }
    })
}

/// The published detection observation.
///
/// Before the first probe this is an *unobserved* snapshot — see
/// [`DetectionSnapshot::observed`].
pub(crate) fn detection_snapshot() -> DetectionSnapshot {
    with_detection_state(|state| DetectionSnapshot {
        installed: state.installed.clone(),
        epoch: state.epoch,
    })
}

/// Restore a previously published observation.
///
/// The published state is per-test-thread, so a test that publishes an
/// observation hands the thread back the state it found — including the
/// *unobserved* state (epoch `0`), which the epoch alone does not carry.
#[cfg(test)]
// allow-test-in-production: a test helper that hands the thread back the observation
// state it found, including the unobserved state the epoch alone does not carry.
pub(crate) fn restore_detection_state(previous: &DetectionSnapshot) {
    with_detection_state(|state| {
        state.installed = previous.installed.clone();
        state.epoch = previous.epoch;
        state.observed = previous.observed();
    })
}

/// The harness profiles the observation says are installed.
///
/// An unobserved snapshot leaves the list untouched — the installed set is
/// unknown until the first probe, so filtering by it would empty the menu.
pub(crate) fn installed_profiles(
    profiles: Vec<HarnessProfile>,
    snapshot: &DetectionSnapshot,
) -> Vec<HarnessProfile> {
    if !snapshot.observed() {
        return profiles;
    }
    let ids: Vec<String> = snapshot.installed.iter().cloned().collect();
    filter_installed_profiles(profiles, &ids)
}

fn filter_installed_profiles(profiles: Vec<HarnessProfile>, ids: &[String]) -> Vec<HarnessProfile> {
    profiles
        .into_iter()
        .filter(|p| !is_automatic_profile(p) || ids.contains(&p.id))
        .collect()
}

pub(crate) fn currently_installed_profiles(profiles: Vec<HarnessProfile>) -> Vec<HarnessProfile> {
    installed_profiles(profiles, &detection_snapshot())
}

/// Actual frozen launches can verify their saved executable while deferred
/// discovery is still pending. Menu derivation keeps using the published set.
pub(crate) fn validate_saved_native_profile(profile: &HarnessProfile) -> Result<bool, String> {
    let native = profile.runtime.is_none()
        || (cfg!(windows) && profile.runtime == Some(crate::models::EnvType::Windows));
    let Some(expected) = version_requirement(&profile.harness).filter(|_| native) else {
        return Ok(false);
    };
    let Some(executable) = profile.executable.as_deref().filter(|path| path.is_file()) else {
        return Ok(false);
    };
    crate::agent::provider::adapters::opencode_version::require_major(executable, expected)?;
    Ok(true)
}

pub(crate) fn canonical_harness(id: &str) -> Option<&'static str> {
    let id = crate::agent::harness_catalog::harness_adapter_id(id);
    DETECTABLE
        .iter()
        .find(|tool| tool.id == id || tool.harness == id)
        .map(|tool| tool.harness)
}

pub(crate) fn canonical_wsl_harness(id: &str) -> Option<&'static str> {
    id.split_once("-wsl-")
        .map(|(base, _)| base)
        .or_else(|| id.strip_suffix("-wsl"))
        .and_then(canonical_harness)
}

fn is_automatic_profile(p: &HarnessProfile) -> bool {
    if p.harness == "opencode" && matches!(p.id.as_str(), "opencode" | "opencode-windows") {
        return true;
    }
    DETECTABLE.iter().any(|tool| {
        p.harness == tool.harness
            && (p.id == tool.id
                || p.id == format!("{}-windows", tool.id)
                || p.id.starts_with(&format!("{}-wsl-", tool.id)))
    })
}

/// Apply the Cline resolver's resolved absolute path onto the profile
/// lists returned by `detect_profiles` (issue #1773 review, review round 1).
///
/// The generic sweep may already have produced a `cline` row with its own
/// recording — via a `cline` stem on `PATH` or an npm-prefix shim. The
/// resolver encodes the documented precedence (`CLINE_BIN_PATH` first, then
/// the npm shim, then the `node_modules` platform binary), so its answer
/// wins over the sweep's whenever it resolves; a generic sweep recording
/// must never shadow it (on Windows the sweep could otherwise leave the
/// row pointed at an unrunnable extensionless shim). Without a resolver
/// result the sweep's recording (or the config-dir row's `None`) stands.
/// The helper either updates the existing row's `executable` or pushes a
/// fresh row when no entry exists yet.
fn apply_resolved_cline_executable(list: &mut Vec<HarnessProfile>, cline_path: &std::path::Path) {
    if let Some(existing) = list.iter_mut().find(|p| p.id == "cline") {
        existing.executable = Some(cline_path.to_path_buf());
    } else {
        list.push(HarnessProfile {
            id: "cline".into(),
            name: "Cline".into(),
            harness: "cline".into(),
            runtime: None,
            wsl_distro: None,
            executable: Some(cline_path.to_path_buf()),
        });
    }
}

fn runtime_profile(profile: &HarnessProfile, runtime: crate::models::EnvType) -> HarnessProfile {
    let label = match runtime {
        crate::models::EnvType::Windows | crate::models::EnvType::WindowsInterop => "Windows",
        crate::models::EnvType::Wsl => "WSL",
    };
    HarnessProfile {
        id: format!("{}-{}", profile.id, label.to_ascii_lowercase()),
        name: format!("{} ({label})", profile.name),
        harness: profile.harness.clone(),
        runtime: Some(runtime),
        wsl_distro: None,
        // Propagate the source profile's resolved executable (issue
        // #1773 review). `cline-windows` is the profile
        // `preferred_profiles` picks on a Windows host — if we leave
        // this `None`, the Routes layer at launch time can't see
        // `CLINE_BIN_PATH` or the node_modules walk we resolved
        // earlier and the spawn fails with `'cline' is not recognized`.
        executable: profile.executable.clone(),
    }
}

/// Preserve custom profiles while choosing one installed runtime per built-in
/// harness. Canonical native ids stay stable for saved provider pairings.
pub(crate) fn preferred_profiles(
    profiles: &[HarnessProfile],
    host: crate::agent::provider::Platform,
    distro: Option<&str>,
) -> Vec<HarnessProfile> {
    preferred_profiles_with_executables(
        profiles,
        host,
        distro,
        CURRENT_EXECUTABLES.get().map(Vec::as_slice),
    )
}

/// True when `profile` is a spawn choice the Spawn Menu should offer on `host`.
///
/// The detector records a runtime-suffixed **mirror** of every native harness
/// next to the bare profile — `<id>-windows` (`runtime_profile` /
/// `detect_windows_from_wsl`) and `<id>-wsl[-<hex>]` (`profiles_from_wsl_probe`).
/// On the host that owns the native install those mirrors are not extra launch
/// choices: [`preferred_profiles`] collapses them back onto the bare id. Left
/// visible they resurrect a duplicate "… (Windows)" / "… (WSL: …)" harness group
/// beside the canonical row — dragging in the Launch Configurations and Provider
/// Routes `reconcile` seeded for the mirror (issue #1864).
///
/// A mirror of a harness that runs natively here is therefore hidden; the bare
/// profile and any mirror of a *foreign-runtime-only* install stay visible.
pub(crate) fn visible_in_spawn_menu(
    profile: &HarnessProfile,
    host: crate::agent::provider::Platform,
) -> bool {
    let native_here = crate::models::Provider::from_db_str(&profile.harness)
        .adapter()
        .descriptor()
        .available_on
        .contains(&host);
    let mirror = matches!(
        profile.runtime,
        Some(crate::models::EnvType::Windows | crate::models::EnvType::Wsl)
    );
    !(host == crate::agent::provider::Platform::Windows && native_here && mirror)
}

fn preferred_profiles_with_executables(
    profiles: &[HarnessProfile],
    host: crate::agent::provider::Platform,
    distro: Option<&str>,
    executable_ids: Option<&[String]>,
) -> Vec<HarnessProfile> {
    use crate::agent::provider::Platform;
    use crate::models::EnvType;
    let automatic = |p: &HarnessProfile, tool: &Detectable| {
        p.harness == tool.harness
            && (p.id == tool.id
                || p.id == format!("{}-windows", tool.id)
                || p.id.starts_with(&format!("{}-wsl-", tool.id)))
    };
    let mut result: Vec<_> = profiles
        .iter()
        .filter(|p| !DETECTABLE.iter().any(|tool| automatic(p, tool)))
        .cloned()
        .collect();
    for tool in DETECTABLE {
        let candidates: Vec<_> = profiles.iter().filter(|p| automatic(p, tool)).collect();
        let chosen = candidates
            .iter()
            .filter_map(|p| {
                let native_executable = executable_ids.is_none_or(|ids| {
                    let id = match p.runtime {
                        Some(EnvType::Windows) => p.id.strip_suffix("-windows").unwrap_or(&p.id),
                        None => &p.id,
                        Some(EnvType::Wsl | EnvType::WindowsInterop) => return false,
                    };
                    ids.iter().any(|installed| installed == id)
                });
                let rank = match (host, p.runtime) {
                    (Platform::Windows, Some(EnvType::Windows))
                        if crate::models::Provider::from_db_str(tool.harness)
                            .adapter()
                            .descriptor()
                            .available_on
                            .contains(&host) =>
                    {
                        if native_executable {
                            0
                        } else {
                            3
                        }
                    }
                    (_, None)
                        if crate::models::Provider::from_db_str(tool.harness)
                            .adapter()
                            .descriptor()
                            .available_on
                            .contains(&host) =>
                    {
                        if native_executable {
                            1
                        } else {
                            3
                        }
                    }
                    (Platform::Windows, Some(EnvType::Wsl))
                        if p.wsl_distro
                            .as_deref()
                            .is_none_or(|d| distro.is_none_or(|current| d == current)) =>
                    {
                        2
                    }
                    (Platform::Linux, Some(EnvType::WindowsInterop)) => 2,
                    _ => return None,
                };
                Some((rank, *p))
            })
            .min_by_key(|(rank, _)| *rank);
        if let Some((rank, chosen)) = chosen {
            let mut chosen = chosen.clone();
            if rank < 2 {
                if let Some(legacy) = candidates.iter().find(|p| p.id == tool.id) {
                    chosen.id = legacy.id.clone();
                    chosen.name = legacy.name.clone();
                } else {
                    chosen.name = tool.name.into();
                }
            }
            result.push(chosen);
        }
    }
    result
}

fn detect_windows_from_wsl() -> Vec<HarnessProfile> {
    let mut script =
        String::from("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ");
    for tool in DETECTABLE {
        if !wsl_probed(tool) {
            continue;
        }
        script.push_str(&format!("if (Get-Command '{}' -CommandType Application -ErrorAction SilentlyContinue) {{ [Console]::WriteLine('buildmesh-harness:{}') }}; ", if tool.id == "commandcode" { "cmdc" } else { tool.binaries[0] }, tool.id));
    }
    let command = crate::env::powershell_command(&script);
    let Ok(output) = crate::process_util::run_command_with_timeout(
        command,
        "Windows harness detection",
        std::time::Duration::from_secs(15),
    ) else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    // DriveFS mount points are already published by WSL in /proc/mounts. Read
    // that table once instead of spawning one wslpath process per drive.
    let mounts = wsl_drive_mounts_from_proc();
    crate::env::set_wsl_drive_mounts(mounts);
    let stdout = String::from_utf8_lossy(&output.stdout);
    DETECTABLE
        .iter()
        .filter(|tool| {
            wsl_probed(tool)
                && stdout
                    .lines()
                    .any(|line| line == format!("buildmesh-harness:{}", tool.id))
        })
        .map(|tool| HarnessProfile {
            id: format!("{}-windows", tool.id),
            name: format!("{} (Windows)", tool.name),
            harness: tool.harness.into(),
            runtime: Some(crate::models::EnvType::WindowsInterop),
            wsl_distro: None,
            executable: None,
        })
        .collect()
}

fn wsl_drive_mounts_from_proc() -> Vec<(char, String)> {
    let Ok(mounts) = std::fs::read_to_string("/proc/mounts") else {
        return Vec::new();
    };
    mounts.lines().filter_map(parse_wsl_drive_mount).collect()
}

fn parse_wsl_drive_mount(line: &str) -> Option<(char, String)> {
    let fields: Vec<_> = line.split_whitespace().collect();
    let source = fields.first()?;
    let mount_field = decode_proc_mount_field(fields.get(1)?)?;
    let mount = mount_field.strip_suffix('/').unwrap_or(&mount_field);
    let fstype = fields.get(2)?;
    let options = fields.get(3).copied().unwrap_or_default();
    if !mount.starts_with('/') || mount == "/" {
        return None;
    }
    let drive = windows_drive_from_mount(source, options).or_else(|| {
        mount
            .rsplit('/')
            .find(|part| part.len() == 1)?
            .chars()
            .next()
    })?;
    if !drive.is_ascii_alphabetic() {
        return None;
    }
    let is_drivefs = fstype.eq_ignore_ascii_case("drvfs")
        || options.split(',').any(|option| {
            option
                .split(';')
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("aname=drvfs"))
        });
    is_drivefs.then(|| (drive.to_ascii_lowercase(), mount.to_string()))
}

fn decode_proc_mount_field(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = String::with_capacity(value.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\'
            && index + 3 < bytes.len()
            && bytes[index + 1..=index + 3]
                .iter()
                .all(|byte| (b'0'..=b'7').contains(byte))
        {
            let byte = (bytes[index + 1] - b'0') * 64
                + (bytes[index + 2] - b'0') * 8
                + (bytes[index + 3] - b'0');
            decoded.push(char::from(byte));
            index += 4;
        } else {
            let character = value[index..].chars().next()?;
            decoded.push(character);
            index += character.len_utf8();
        }
    }
    Some(decoded)
}

fn windows_drive_from_mount(source: &str, options: &str) -> Option<char> {
    let source_drive = source
        .as_bytes()
        .get(0..2)
        .filter(|drive| drive[0].is_ascii_alphabetic() && drive[1] == b':')
        .map(|drive| drive[0] as char);
    source_drive.or_else(|| {
        options.split(';').find_map(|option| {
            let path = option.strip_prefix("path=")?;
            path.as_bytes()
                .get(0..2)
                .filter(|drive| drive[0].is_ascii_alphabetic() && drive[1] == b':')
                .map(|drive| drive[0] as char)
        })
    })
}

/// One bounded login-shell probe, with executable checks rather than config
/// directory heuristics: a stale guest config must not advertise a launch.
fn detect_wsl_profiles() -> Vec<HarnessProfile> {
    let Some(distro) = crate::env::get_default_wsl_distro() else {
        return Vec::new();
    };
    let mut script = String::from("export PATH=\"$HOME/.local/bin:$HOME/.npm-global/bin:$PATH\"; ");
    for drive in 'a'..='z' {
        script.push_str(&format!("mount=$(wslpath -u '{drive}:\\' 2>/dev/null) && printf 'buildmesh-mount:{drive}:%s\\n' \"$mount\"; "));
    }
    for tool in DETECTABLE {
        if !wsl_probed(tool) {
            continue;
        }
        let binary = if tool.id == "commandcode" {
            "cmd"
        } else {
            tool.binaries[0]
        };
        let config_guard = match (
            CONFIG_CORROBORATED.contains(&tool.id),
            tool.config_dirs.first(),
        ) {
            (true, Some(dir)) => format!(" && [ -d \"$HOME/{dir}\" ]"),
            _ => String::new(),
        };
        script.push_str(&format!(
            "if command -v {binary} >/dev/null 2>&1{config_guard}; then printf 'buildmesh-harness:{}\\n'; fi; ",
            tool.id,
        ));
    }
    let mut command = crate::process_util::command_no_window("wsl.exe");
    command.args(["-d", &distro, "--cd", "~", "--exec", "sh", "-lc", &script]);
    match crate::process_util::run_command_with_timeout(
        command,
        "WSL harness detection",
        std::time::Duration::from_secs(10),
    ) {
        Ok(output) if output.status.success() => {
            let output = String::from_utf8_lossy(&output.stdout);
            let mounts = output
                .lines()
                .filter_map(|line| {
                    let (drive, mount) = line.strip_prefix("buildmesh-mount:")?.split_once(':')?;
                    let drive = drive.chars().next()?;
                    (drive.is_ascii_lowercase() && mount.starts_with('/'))
                        .then(|| (drive, mount.to_string()))
                })
                .collect();
            crate::env::set_wsl_drive_mounts(mounts);
            profiles_from_wsl_probe(&output, &distro)
        }
        Ok(_) | Err(_) => Vec::new(),
    }
}

fn profiles_from_wsl_probe(output: &str, distro: &str) -> Vec<HarnessProfile> {
    DETECTABLE
        .iter()
        .filter(|tool| {
            wsl_probed(tool)
                && output
                    .lines()
                    .any(|line| line == format!("buildmesh-harness:{}", tool.id))
        })
        .map(|tool| {
            let mut profile = runtime_profile(
                &HarnessProfile {
                    id: tool.id.into(),
                    name: tool.name.into(),
                    harness: tool.harness.into(),
                    runtime: None,
                    wsl_distro: None,
                    executable: None,
                },
                crate::models::EnvType::Wsl,
            );
            profile
                .id
                .push_str(&format!("-{}", hex::encode(distro.as_bytes())));
            profile.name = format!("{} (WSL: {distro})", tool.name);
            profile.wsl_distro = Some(distro.into());
            profile
        })
        .collect()
}

#[cfg(test)]
// allow-test-in-production: this detection pin predates the sibling-test-file rule. Perch is one more detectable binary; moving the suite is out of scope.
mod tests {

    #[test]
    fn parses_wsl_drivefs_mounts_without_process_probes() {
        let mounts = [
            r#"C:\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\;uid=1000 0 0"#,
            r#"tmpfs /tmp tmpfs rw 0 0"#,
            r#"D:\134 /mnt/d drvfs rw 0 0"#,
            r#"E:\134 /drives/e 9p rw,noatime,aname=drvfs 0 0"#,
            r#"F:\134 /Windows\040Drives/f 9p rw,noatime,aname=drvfs 0 0"#,
        ];
        let parsed: Vec<_> = mounts
            .iter()
            .filter_map(|line| super::parse_wsl_drive_mount(line))
            .collect();
        assert_eq!(
            parsed,
            vec![
                ('c', "/mnt/c".into()),
                ('d', "/mnt/d".into()),
                ('e', "/drives/e".into()),
                ('f', "/Windows Drives/f".into()),
            ]
        );
    }

    #[test]
    fn removed_native_installation_exposes_foreign_fallback() {
        use crate::agent::provider::Platform;
        use crate::models::EnvType;
        let profiles = vec![
            crate::preferences::HarnessProfile {
                id: "mcode".into(),
                name: "MiniMax Code".into(),
                harness: "mcode".into(),
                runtime: None,
                wsl_distro: None,
                executable: None,
            },
            crate::preferences::HarnessProfile {
                id: "mcode-windows".into(),
                name: "MiniMax Code (Windows)".into(),
                harness: "mcode".into(),
                runtime: Some(EnvType::Windows),
                wsl_distro: None,
                executable: None,
            },
            crate::preferences::HarnessProfile {
                id: "mcode-wsl-test".into(),
                name: "MiniMax Code (WSL)".into(),
                harness: "mcode".into(),
                runtime: Some(EnvType::Wsl),
                wsl_distro: None,
                executable: None,
            },
            crate::preferences::HarnessProfile {
                id: "custom".into(),
                name: "Custom".into(),
                harness: "anthropic".into(),
                runtime: None,
                wsl_distro: None,
                executable: None,
            },
        ];
        let installed = super::filter_installed_profiles(profiles, &["mcode-wsl-test".into()]);
        let menu = super::preferred_profiles(&installed, Platform::Windows, None);
        assert_eq!(menu.len(), 2);
        assert_eq!(
            menu.iter().find(|p| p.harness == "mcode").unwrap().runtime,
            Some(EnvType::Wsl)
        );
        assert!(menu.iter().any(|p| p.id == "custom"));
    }

    #[test]
    fn preferred_profiles_keeps_wsl_installation_for_existing_runtime_resolution() {
        use crate::agent::provider::Platform;
        use crate::models::EnvType;
        let profiles = vec![crate::preferences::HarnessProfile {
            id: "codex-wsl-test".into(),
            name: "Codex (WSL: Test)".into(),
            harness: "codex".into(),
            runtime: Some(EnvType::Wsl),
            wsl_distro: Some("Test".into()),
            executable: None,
        }];
        let menu = super::preferred_profiles_with_executables(
            &profiles,
            Platform::Windows,
            Some("Test"),
            Some(&[]),
        );
        assert_eq!(menu[0].runtime, Some(EnvType::Wsl));
    }

    #[test]
    fn preferred_installations_deduplicate_native_and_cross_runtime_copies() {
        use crate::agent::provider::Platform;
        use crate::models::EnvType;
        let profile = |id: &str, harness: &str, runtime| crate::preferences::HarnessProfile {
            id: id.into(),
            name: if harness == "mcode" {
                "MiniMax Code".into()
            } else {
                "Meta Muse (WSL)".into()
            },
            harness: harness.into(),
            runtime,
            wsl_distro: None,
            executable: None,
        };
        let profiles = vec![
            profile("mcode", "mcode", None),
            profile("mcode-windows", "mcode", Some(EnvType::Windows)),
            profile("mcode-wsl-test", "mcode", Some(EnvType::Wsl)),
            profile("muse-wsl-test", "muse", Some(EnvType::Wsl)),
        ];
        let menu = super::preferred_profiles(&profiles, Platform::Windows, Some("Ubuntu"));
        assert_eq!(menu.len(), 2);
        let mcode = menu.iter().find(|p| p.harness == "mcode").unwrap();
        assert_eq!(mcode.id, "mcode");
        assert_eq!(mcode.name, "MiniMax Code");
        assert_eq!(mcode.runtime, Some(EnvType::Windows));
        assert_eq!(
            menu.iter().find(|p| p.harness == "muse").unwrap().runtime,
            Some(EnvType::Wsl)
        );
        let mut linux = profiles;
        linux
            .iter_mut()
            .find(|p| p.id == "mcode-windows")
            .unwrap()
            .runtime = Some(EnvType::WindowsInterop);
        linux.push(profile(
            "grok-windows",
            "grok",
            Some(EnvType::WindowsInterop),
        ));
        let menu = super::preferred_profiles(&linux, Platform::Linux, None);
        assert_eq!(menu.len(), 2);
        assert_eq!(
            menu.iter().find(|p| p.harness == "mcode").unwrap().runtime,
            None
        );
        assert_eq!(
            menu.iter().find(|p| p.harness == "grok").unwrap().runtime,
            Some(EnvType::WindowsInterop)
        );
    }

    /// Issue #1864 follow-up — a runtime-suffixed mirror of a harness that runs
    /// natively on Windows is not a second spawn choice: `preferred_profiles`
    /// collapses it onto the bare id, so leaving it visible resurrects a
    /// duplicate "… (Windows)" harness group beside the canonical row (and pulls
    /// in the Launch Configurations / Routes seeded for the mirror).
    #[test]
    fn windows_mirror_of_native_harness_is_not_a_spawn_choice() {
        use crate::agent::provider::Platform;
        use crate::models::EnvType;
        let profile = |id: &str, runtime| crate::preferences::HarnessProfile {
            id: id.into(),
            name: id.into(),
            harness: "anthropic".into(),
            runtime,
            wsl_distro: None,
            executable: None,
        };
        // Mirrors of a Windows-capable harness are hidden on a Windows host.
        assert!(!super::visible_in_spawn_menu(
            &profile("claude-windows", Some(EnvType::Windows)),
            Platform::Windows
        ));
        assert!(!super::visible_in_spawn_menu(
            &profile("claude-wsl-5562756e7475", Some(EnvType::Wsl)),
            Platform::Windows
        ));
        // The bare canonical profile stays.
        assert!(super::visible_in_spawn_menu(
            &profile("claude", None),
            Platform::Windows
        ));
        // On a Linux host the Windows-interop mirror discovered from WSL is a
        // real choice, so it stays visible.
        assert!(super::visible_in_spawn_menu(
            &profile("claude-windows", Some(EnvType::WindowsInterop)),
            Platform::Linux
        ));
    }

    #[test]
    fn executable_foreign_install_beats_stale_native_config_directory() {
        use crate::agent::provider::Platform;
        use crate::models::EnvType;
        let profile = |id: &str, runtime| crate::preferences::HarnessProfile {
            id: id.into(),
            name: "MiniMax Code".into(),
            harness: "mcode".into(),
            runtime,
            wsl_distro: None,
            executable: None,
        };
        let profiles = vec![
            profile("mcode", None),
            profile("mcode-wsl-test", Some(EnvType::Wsl)),
        ];
        let menu = super::preferred_profiles_with_executables(
            &profiles,
            Platform::Windows,
            Some("Ubuntu"),
            Some(&[]),
        );
        let chosen = menu.iter().find(|p| p.harness == "mcode").unwrap();
        assert_eq!(chosen.runtime, Some(EnvType::Wsl));
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires Muse installed in the default WSL distribution"]
    fn live_wsl_detection_finds_muse_and_drive_mounts() {
        let profiles = super::detect_wsl_profiles();
        let muse = profiles
            .iter()
            .find(|p| p.harness == "muse")
            .expect("Muse must be discovered");
        assert_eq!(muse.runtime, Some(crate::models::EnvType::Wsl));
        assert_eq!(muse.wsl_distro, crate::env::get_default_wsl_distro());
        let host = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let guest = crate::env::windows_to_wsl(&host);
        let mut command = crate::process_util::command_no_window("wsl.exe");
        command.args([
            "-d",
            muse.wsl_distro.as_deref().unwrap(),
            "--exec",
            "wslpath",
            "-u",
            &host,
        ]);
        let output = crate::process_util::run_command_with_timeout(
            command,
            "verify mount",
            std::time::Duration::from_secs(10),
        )
        .unwrap();
        assert!(output.status.success());
        assert_eq!(guest, String::from_utf8(output.stdout).unwrap().trim());
        assert_eq!(
            std::fs::canonicalize(crate::env::to_host_path(&guest)).unwrap(),
            std::fs::canonicalize(host).unwrap()
        );
    }
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn wsl_probe_only_advertises_known_executables_with_explicit_runtime() {
        let profiles = profiles_from_wsl_probe("welcome\nbuildmesh-harness:muse\nbuildmesh-harness:codex\nbuildmesh-harness:unknown\nbuildmesh-harness:muse\n", "Ubuntu");
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["muse-wsl-5562756e7475", "codex-wsl-5562756e7475"]
        );
        assert_eq!(profiles[0].name, "Meta Muse (WSL: Ubuntu)");
        assert_eq!(profiles[0].wsl_distro.as_deref(), Some("Ubuntu"));
        assert_eq!(profiles[0].harness, "muse");
        assert_eq!(profiles[0].runtime, Some(crate::models::EnvType::Wsl));
        assert!(profiles_from_wsl_probe("command not found", "Ubuntu").is_empty());
    }

    /// Issue #1773 — Cline is explicitly excluded from the WSL cross-runtime
    /// probes (WSL behaviour is undocumented and untested), so even a guest
    /// that reports `cline` on PATH must not produce a WSL profile. The
    /// Windows-from-WSL probe shares the same exclusion via `wsl_probed`.
    #[test]
    fn wsl_probe_excludes_cline() {
        assert!(
            !wsl_probed(
                DETECTABLE
                    .iter()
                    .find(|tool| tool.id == "cline")
                    .expect("cline row")
            ),
            "cline must be listed in WSL_EXCLUDED so the guest probes skip it"
        );
        let profiles = profiles_from_wsl_probe(
            "buildmesh-harness:cline\nbuildmesh-harness:codex\n",
            "Ubuntu",
        );
        assert_eq!(
            profiles
                .iter()
                .map(|p| p.harness.as_str())
                .collect::<Vec<_>>(),
            vec!["codex"],
            "the WSL probe must not conjure a cline profile; got {profiles:?}"
        );
    }

    /// Build an `exists` closure that reports the given paths (as strings) as
    /// present and everything else as absent. Backslashes are normalised to `/`
    /// so fixtures can use plain `/`-joined strings, and matching is
    /// case-insensitive to model the Windows filesystem `PATHEXT` relies on
    /// (a binary `claude.exe` on disk satisfies the `.EXE` extension probe).
    fn fake_fs(present: &[&str]) -> impl Fn(&Path) -> bool {
        let set: HashSet<String> = present
            .iter()
            .map(|s| s.replace('\\', "/").to_lowercase())
            .collect();
        move |p: &Path| set.contains(&p.to_string_lossy().replace('\\', "/").to_lowercase())
    }

    fn dirs(parts: &[&str]) -> Vec<PathBuf> {
        parts.iter().map(PathBuf::from).collect()
    }

    #[test]
    fn detects_binary_present_on_path() {
        let path_dirs = dirs(&["/usr/local/bin", "/usr/bin"]);
        let exists = fake_fs(&["/usr/local/bin/claude"]);
        let profiles = detect_profiles(&path_dirs, &[""], None, &exists);
        let ids: Vec<_> = profiles.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["claude", "claude-cloud"]);
        assert_eq!(profiles[0].name, "Claude Code");
        assert_eq!(profiles[0].harness, "anthropic");
    }

    #[test]
    fn version_requirement_resolves_legacy_opencode_harness() {
        assert_eq!(version_requirement("opencode"), Some(2));
        assert_eq!(version_requirement("opencode2"), Some(2));
    }

    #[test]
    fn canonical_harness_resolves_legacy_opencode_id() {
        assert_eq!(canonical_harness("opencode"), Some("opencode2"));
        assert_eq!(
            canonical_wsl_harness("opencode-wsl-Ubuntu"),
            Some("opencode2")
        );
    }

    #[test]
    fn flags_absent_binary_as_not_detected() {
        let path_dirs = dirs(&["/usr/bin"]);
        // Nothing on disk → no profiles at all.
        let exists = fake_fs(&[]);
        let profiles = detect_profiles(&path_dirs, &[""], None, &exists);
        assert!(profiles.is_empty(), "no binaries present → no profiles");
    }

    #[test]
    fn detects_only_the_present_subset() {
        let path_dirs = dirs(&["/bin"]);
        let exists = fake_fs(&["/bin/codex", "/bin/opencode"]);
        let mut ids: Vec<_> = detect_profiles(&path_dirs, &[""], None, &exists)
            .into_iter()
            .map(|p| p.id)
            .collect();
        ids.sort();
        assert_eq!(ids, vec!["codex", "opencode2"]);
    }

    #[test]
    fn detects_cursor_agent_binary_without_matching_cursor_ide_binary() {
        let path_dirs = dirs(&["/bin"]);
        let exists = fake_fs(&["/bin/cursor-agent", "/bin/cursor"]);
        let profiles = detect_profiles(&path_dirs, &[""], None, &exists);
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].id, "cursor");
        assert_eq!(profiles[0].name, "Cursor Agent");
        assert_eq!(profiles[0].harness, "cursor");
    }

    #[test]
    fn cursor_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.cursor"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["cursor"]
        );
    }

    #[test]
    fn windows_extension_resolves_the_binary() {
        // `claude` itself isn't on disk, but `claude.exe` (via PATHEXT) is.
        let path_dirs = dirs(&["C:/tools"]);
        let exists = fake_fs(&["C:/tools/claude.exe"]);
        let profiles = detect_profiles(&path_dirs, &["", ".EXE"], None, &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["claude", "claude-cloud"]
        );
    }

    #[cfg(windows)]
    #[test]
    fn supplemental_user_bin_dirs_prefer_localappdata_for_devin() {
        let _env = crate::env::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os("LOCALAPPDATA");
        let home = PathBuf::from(r"C:\Users\me");

        unsafe {
            std::env::set_var("LOCALAPPDATA", r"D:\CustomLocal");
        }
        let custom = super::supplemental_user_bin_dirs(Some(&home));
        assert!(custom.contains(&PathBuf::from(r"D:\CustomLocal\devin\cli\bin")));

        unsafe {
            std::env::remove_var("LOCALAPPDATA");
        }
        let fallback = super::supplemental_user_bin_dirs(Some(&home));
        assert!(fallback.contains(&PathBuf::from(r"C:\Users\me\AppData\Local\devin\cli\bin")));

        match previous {
            Some(value) => unsafe { std::env::set_var("LOCALAPPDATA", value) },
            None => unsafe { std::env::remove_var("LOCALAPPDATA") },
        }
    }

    #[test]
    fn config_dir_alone_counts_as_installed() {
        // No binary on PATH, but ~/.claude exists → Claude Code still offered.
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.claude"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["claude"]
        );
    }

    /// Kimi Code (#918) ships `~/.kimi/` for config alongside the `kimi` binary.
    /// A shell-function/alias install that exposes only the config dir (no
    /// PATH entry) must still surface as a Kimi Code harness — same
    /// rationale as the Claude config-dir test above.
    #[test]
    fn kimi_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.kimi"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["kimi"]
        );
    }

    /// MiniMax Code CLI (`mcode`) ships `~/.mcode/` or `~/.minimax-code/` for config alongside the `mcode` binary.
    #[test]
    fn mcode_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.mcode"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["mcode"]
        );

        let exists_alt = fake_fs(&["/home/me/.minimax-code"]);
        let profiles_alt = detect_profiles(&path_dirs, &[""], Some(&home), &exists_alt);
        assert_eq!(
            profiles_alt
                .iter()
                .map(|p| p.id.as_str())
                .collect::<Vec<_>>(),
            vec!["mcode"]
        );
    }

    /// DeepSeek Harness (`dsh`) ships `~/.dsh/` or `~/.deepseek-harness/` for config alongside the `dsh` binary.
    #[test]
    fn dsh_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.dsh"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["dsh"]
        );

        let exists_alt = fake_fs(&["/home/me/.deepseek-harness"]);
        let profiles_alt = detect_profiles(&path_dirs, &[""], Some(&home), &exists_alt);
        assert_eq!(
            profiles_alt
                .iter()
                .map(|p| p.id.as_str())
                .collect::<Vec<_>>(),
            vec!["dsh"]
        );
    }

    #[test]
    fn dsh_binary_without_deepseek_config_is_not_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/usr/bin/dsh"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert!(
            !profiles.iter().any(|p| p.id == "dsh"),
            "a bare /usr/bin/dsh must NOT detect DeepSeek Harness; got {profiles:?}"
        );
    }

    #[test]
    fn dsh_binary_with_deepseek_config_is_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/usr/bin/dsh", "/home/me/.dsh"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        let dsh = profiles
            .iter()
            .find(|p| p.id == "dsh")
            .expect("dsh must be detected when its config dir exists");
        assert_eq!(dsh.executable.as_deref(), Some(Path::new("/usr/bin/dsh")));
    }

    #[test]
    fn agy_binary_without_antigravity_config_is_not_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/usr/bin/agy"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert!(
            !profiles.iter().any(|p| p.id == "agy"),
            "a bare /usr/bin/agy must NOT detect Antigravity; got {profiles:?}"
        );
    }

    #[test]
    fn native_config_corroborated_binaries_keep_the_generic_selection_on_windows() {
        use crate::agent::provider::Platform;
        use crate::models::EnvType;
        let path_dirs = dirs(&[
            r"C:\Users\me\AppData\Local\agy\bin",
            r"C:\Users\me\AppData\Roaming\npm",
        ]);
        let home = PathBuf::from(r"C:\Users\me");
        let exists = fake_fs(&[
            r"C:\Users\me\AppData\Local\agy\bin\agy.EXE",
            r"C:\Users\me\.gemini/antigravity-cli",
            r"C:\Users\me\AppData\Roaming\npm\dsh.CMD",
            r"C:\Users\me\.dsh",
        ]);
        let (executables, _) = super::installed_and_executable_profiles(
            &path_dirs,
            &["", ".EXE", ".CMD"],
            Some(&home),
            &exists,
        );
        let ids: Vec<String> = executables.into_iter().map(|p| p.id).collect();
        for harness in super::CONFIG_CORROBORATED {
            assert!(
                ids.iter().any(|id| id == harness),
                "{harness} missing from {ids:?}"
            );
            let profile = |id: String, runtime| crate::preferences::HarnessProfile {
                id,
                name: harness.to_string(),
                harness: harness.to_string(),
                runtime,
                wsl_distro: (runtime == Some(EnvType::Wsl)).then(|| "Ubuntu".into()),
                executable: None,
            };
            let profiles = vec![
                profile(harness.to_string(), None),
                profile(format!("{harness}-windows"), Some(EnvType::Windows)),
                profile(format!("{harness}-wsl-5562756e7475"), Some(EnvType::Wsl)),
            ];
            let menu = super::preferred_profiles_with_executables(
                &profiles,
                Platform::Windows,
                Some("Ubuntu"),
                Some(&ids),
            );
            let chosen = menu.iter().find(|p| p.harness == *harness).unwrap();
            assert_ne!(chosen.runtime, Some(EnvType::Wsl), "got {menu:?}");
        }
    }

    #[test]
    fn config_dir_only_install_is_installed_but_not_a_current_executable() {
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.gemini/antigravity-cli"]);
        let (executables, installed) =
            super::installed_and_executable_profiles(&[], &[""], Some(&home), &exists);
        assert!(executables.is_empty(), "got {executables:?}");
        assert!(installed.iter().any(|p| p.id == "agy"), "got {installed:?}");
    }

    /// Command Code ships `~/.commandcode/` for config and auth credentials alongside the `cmdc`/`cmd` binary.
    #[test]
    fn commandcode_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.commandcode"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["commandcode"]
        );
    }

    /// On Windows, `cmd.exe` in System32 must NOT false-positive Command Code.
    #[test]
    #[cfg(windows)]
    fn windows_cmd_exe_alone_does_not_detect_commandcode() {
        let path_dirs = dirs(&["C:/Windows/System32"]);
        let exists = fake_fs(&["C:/Windows/System32/cmd.exe"]);
        let profiles = detect_profiles(&path_dirs, &["", ".EXE", ".CMD"], None, &exists);
        assert!(
            !profiles.iter().any(|p| p.id == "commandcode"),
            "System32/cmd.exe must NOT detect Command Code on Windows; got {profiles:?}"
        );
    }

    /// On Windows, `cmdc.cmd` on PATH must detect Command Code.
    #[test]
    #[cfg(windows)]
    fn windows_cmdc_detects_commandcode() {
        let path_dirs = dirs(&["C:/Users/me/AppData/Roaming/npm"]);
        let exists = fake_fs(&["C:/Users/me/AppData/Roaming/npm/cmdc.cmd"]);
        let profiles = detect_profiles(&path_dirs, &["", ".CMD", ".EXE"], None, &exists);
        assert!(
            profiles.iter().any(|p| p.id == "commandcode"),
            "cmdc.cmd must detect Command Code on Windows; got {profiles:?}"
        );
    }

    /// On Unix, `cmd` on PATH must detect Command Code, while `cmdc` alone does not.
    #[test]
    #[cfg(not(windows))]
    fn unix_cmd_detects_commandcode() {
        let path_dirs = dirs(&["/usr/local/bin"]);
        let exists = fake_fs(&["/usr/local/bin/cmd"]);
        let profiles = detect_profiles(&path_dirs, &[""], None, &exists);
        assert!(
            profiles.iter().any(|p| p.id == "commandcode"),
            "cmd on Unix must detect Command Code; got {profiles:?}"
        );

        let exists_cmdc = fake_fs(&["/usr/local/bin/cmdc"]);
        let profiles_cmdc = detect_profiles(&path_dirs, &[""], None, &exists_cmdc);
        assert!(
            !profiles_cmdc.iter().any(|p| p.id == "commandcode"),
            "cmdc alone on Unix must NOT detect Command Code; got {profiles_cmdc:?}"
        );
    }

    /// Antigravity (issue #1287) declares Antigravity-only config dirs
    /// (`.gemini/antigravity-cli/`, `.antigravity/`, `.antigravitycli/`).
    /// A bare `.agy` directory is NOT one of them, so a stray `.agy`
    /// subfolder in $HOME can't conjure it — the same anti-false-positive
    /// discipline the cursor-agent stem note at the top of this file
    /// applies. Regression pin for the explicit `.agy` exclusion: if a
    /// future change ever adds `.agy` as a declared config dir, this test
    /// trips and the reviewer is forced to consider the false-positive
    /// surface that opens up.
    #[test]
    fn agy_does_not_recognise_a_bare_dot_agy_dir() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.agy"]); // not a declared config dir
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert!(
            profiles.is_empty(),
            ".agy/ alone must NOT detect Antigravity (false-positive risk — \
             e.g. another tool using that name); got {profiles:?}"
        );
    }

    /// Antigravity (issue #1287) installs its CLI under
    /// `~/.gemini/antigravity-cli/`. A shell-function / alias install that
    /// exposes only the config dir (no PATH entry) must still surface as
    /// an Antigravity harness. Mirrors the rationale in the kimi and
    /// mcode config-dir tests above.
    #[test]
    fn agy_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.gemini/antigravity-cli"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["agy"]
        );

        // The IDE-fork home and the symlink-layer home must count too —
        // mirrors the dual-`.kimi` / dual-`.mcode` pattern used for
        // installs that surface under more than one name.
        let exists_alt = fake_fs(&["/home/me/.antigravity"]);
        let profiles_alt = detect_profiles(&path_dirs, &[""], Some(&home), &exists_alt);
        assert_eq!(
            profiles_alt
                .iter()
                .map(|p| p.id.as_str())
                .collect::<Vec<_>>(),
            vec!["agy"]
        );

        let exists_sym = fake_fs(&["/home/me/.antigravitycli"]);
        let profiles_sym = detect_profiles(&path_dirs, &[""], Some(&home), &exists_sym);
        assert_eq!(
            profiles_sym
                .iter()
                .map(|p| p.id.as_str())
                .collect::<Vec<_>>(),
            vec!["agy"]
        );
    }

    /// Antigravity's detection signals are scoped to Antigravity-specific
    /// subdirs — `.gemini/` *alone* is deliberately NOT in the list, because
    /// that directory is shared with Google Gemini CLI. A user with only
    /// Gemini CLI installed (no Antigravity CLI anywhere) must not see
    /// Antigravity appear in the launch menu — false positives there cascade
    /// into a launch-time failure ("command not found") that no schema
    /// check would catch.
    #[test]
    fn agy_does_not_recognise_a_bare_dot_gemini_dir() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        // ~/.gemini exists but ~/.gemini/antigravity-cli does not — Gemini
        // CLI only, no Antigravity. Must NOT detect.
        let exists = fake_fs(&["/home/me/.gemini"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert!(
            profiles.is_empty(),
            ".gemini/ alone must NOT detect Antigravity (shared with Gemini CLI); \
             got {profiles:?}"
        );
    }

    /// Freebuff (issue #1437) stores its upstream config under `~/.config/manicode/`.
    /// A shell-function or alias install that exposes only the config dir (no
    /// PATH entry) must still surface as a Freebuff harness.
    #[test]
    fn freebuff_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.config/manicode"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["freebuff"]
        );
    }

    /// Freebuff installed globally via npm in `%APPDATA%\npm` or `~/.npm-global/bin`
    /// must be detected when that directory is on the search path.
    #[test]
    fn freebuff_npm_prefix_bin_detected() {
        let path_dirs = dirs(&["C:/Users/me/AppData/Roaming/npm"]);
        let exists = fake_fs(&["C:/Users/me/AppData/Roaming/npm/freebuff.cmd"]);
        let profiles = detect_profiles(&path_dirs, &["", ".CMD", ".EXE"], None, &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["freebuff"]
        );
    }

    /// Cline (issue #1773) ships `~/.cline` as its config root. A
    /// shell-function / alias install that exposes only the config directory
    /// (no PATH entry) must still surface as a Cline harness — same rationale
    /// as the `.claude` / `.kimi` / `.mcode` config-dir tests above.
    #[test]
    fn cline_config_dir_alone_counts_as_installed() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.cline"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["cline"]
        );
        assert_eq!(profiles[0].harness, "cline");
    }

    /// The npm shim (`cline.cmd`) in the npm prefix bin must detect Cline on
    /// Windows — the same probe Freebuff / Command Code rely on.
    #[test]
    fn cline_npm_prefix_shim_detected() {
        let path_dirs = dirs(&["C:/Users/me/AppData/Roaming/npm"]);
        let exists = fake_fs(&["C:/Users/me/AppData/Roaming/npm/cline.cmd"]);
        let profiles = detect_profiles(&path_dirs, &["", ".CMD", ".EXE"], None, &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["cline"]
        );
    }

    #[test]
    fn detected_ids_resolve_to_their_legacy_provider() {
        use crate::models::Provider;
        // The harness field of every detectable maps to a real legacy provider.
        let path_dirs = dirs(&["/bin"]);
        let exists = fake_fs(&[
            "/bin/claude",
            "/bin/codex",
            "/bin/cursor-agent",
            "/bin/agy",
            "/bin/opencode",
            "/bin/cline",
            "/bin/grok",
            "/bin/kimi",
            "/bin/mcode",
            "/bin/dsh",
            "/bin/cmdc",
            "/bin/cmd",
            "/bin/freebuff",
            "/bin/perch",
            "/bin/devin",
            "/home/me/.dsh",
            "/home/me/.gemini/antigravity-cli",
        ]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(Path::new("/home/me")), &exists);
        for p in &profiles {
            // from_db_str never errs; assert the harness isn't an accidental typo
            // by checking it round-trips to a non-default variant where expected.
            let provider = Provider::from_db_str(&p.harness);
            match p.id.as_str() {
                "claude" => assert_eq!(provider, Provider::Anthropic),
                "codex" => assert_eq!(provider, Provider::Codex),
                "cursor" => assert_eq!(provider, Provider::Cursor),
                "agy" => assert_eq!(provider, Provider::Agy),
                "opencode2" => assert_eq!(provider, Provider::OpenCode2),
                "cline" => assert_eq!(provider, Provider::Cline),
                "grok" => assert_eq!(provider, Provider::Grok),
                "kimi" => assert_eq!(provider, Provider::Kimi),
                "mcode" => assert_eq!(provider, Provider::Mcode),
                "dsh" => assert_eq!(provider, Provider::Dsh),
                "commandcode" => assert_eq!(provider, Provider::CommandCode),
                "freebuff" => assert_eq!(provider, Provider::Freebuff),
                "perch" => assert_eq!(provider, Provider::Perch),
                "devin" => assert_eq!(provider, Provider::Devin),
                "claude-cloud" => assert_eq!(provider, Provider::ClaudeCloud),
                other => panic!("unexpected detected id {other}"),
            }
        }
    }

    #[test]
    fn detect_profiles_against_a_real_temp_filesystem() {
        // End-to-end over the real `Path::exists` probe (not the fake closure):
        // a present binary is detected, an absent one is not. Hermetic — uses a
        // unique temp dir keyed on the process id and cleans up after itself.
        let root = std::env::temp_dir().join(format!("bm-detect-test-{}", std::process::id()));
        let bin_dir = root.join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        // Only `codex` exists on disk; `claude`/`agy`/`opencode` do not.
        std::fs::write(bin_dir.join("codex"), b"#!/bin/sh\n").unwrap();

        let profiles = detect_profiles(
            std::slice::from_ref(&bin_dir),
            &[""],
            None,
            &|p: &std::path::Path| p.exists(),
        );

        let ids: Vec<_> = profiles.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["codex"], "only the on-disk binary is detected");
        assert_eq!(
            profiles[0].executable.as_deref(),
            Some(bin_dir.join("codex").as_path()),
            "the detected profile must carry the resolved path the spawn uses"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    // ----- Issue #1773 review: executable plumbing -----

    use std::path::PathBuf;

    fn cline_profile(id: &str, executable: Option<PathBuf>) -> HarnessProfile {
        HarnessProfile {
            id: id.into(),
            name: "Cline".into(),
            harness: "cline".into(),
            runtime: None,
            wsl_distro: None,
            executable,
        }
    }

    /// Issue #1773 review — when `detect_profiles` already produced a
    /// `cline` row (e.g. via the `~/.cline` config-dir probe) and the
    /// resolver returns an absolute path, that path must be patched onto
    /// the existing row rather than dropped on the floor (the prior
    /// code skipped the patch when the id was already present, leaving
    /// the row with `executable: None` and the spawn silently failing
    /// with `'cline' is not recognized`).
    #[test]
    fn apply_resolved_cline_executable_patches_existing_profile() {
        let resolved = PathBuf::from("/Users/me/.npm/cline.cmd");
        let mut list = vec![cline_profile("cline", None)];
        super::apply_resolved_cline_executable(&mut list, &resolved);
        assert_eq!(
            list.len(),
            1,
            "the helper must mutate the existing row, not push a duplicate"
        );
        assert_eq!(list[0].executable.as_deref(), Some(resolved.as_path()));
    }

    /// Review round 1 — the resolver's documented order puts `CLINE_BIN_PATH`
    /// first, so an override answer replaces any earlier recording, including
    /// a previously-resolved path.
    #[test]
    fn apply_resolved_cline_executable_replaces_stale_path() {
        let prior = PathBuf::from("/old/path/cline.exe");
        let override_path = PathBuf::from("/Users/me/bin/cline");
        let mut list = vec![cline_profile("cline", Some(prior.clone()))];
        super::apply_resolved_cline_executable(&mut list, &override_path);
        assert_eq!(list[0].executable.as_deref(), Some(override_path.as_path()));
    }

    /// Review round 1 — a generic sweep recording (e.g. a `PATH` binary)
    /// must not shadow the resolver's documented-precedence answer.
    #[test]
    fn apply_resolved_cline_executable_prefers_resolver_over_sweep() {
        let sweep = PathBuf::from("/usr/local/bin/cline");
        let resolved = PathBuf::from("/Users/me/.npm/cline.cmd");
        let mut list = vec![cline_profile("cline", Some(sweep))];
        super::apply_resolved_cline_executable(&mut list, &resolved);
        assert_eq!(list[0].executable.as_deref(), Some(resolved.as_path()));
    }

    #[test]
    fn apply_resolved_cline_executable_pushes_when_id_absent() {
        let resolved = PathBuf::from("/Users/me/.npm/cline.cmd");
        let mut list: Vec<HarnessProfile> = vec![];
        super::apply_resolved_cline_executable(&mut list, &resolved);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "cline");
        assert_eq!(list[0].executable.as_deref(), Some(resolved.as_path()));
    }

    /// Issue #1773 review — `runtime_profile` produced the
    /// `cline-windows` profile that `preferred_profiles` selects on a
    /// Windows host, but its hardcoded `executable: None` discarded the
    /// resolved path before it could reach the launch router. The fix
    /// propagates the source profile's executable onto the
    /// runtime-derived copy.
    #[test]
    fn runtime_profile_propagates_executable() {
        use crate::models::EnvType;
        let resolved = PathBuf::from("/Users/me/.npm/cline.cmd");
        let source = cline_profile("cline", Some(resolved.clone()));
        let derived = super::runtime_profile(&source, EnvType::Windows);
        assert_eq!(derived.id, "cline-windows");
        assert_eq!(
            derived.executable.as_deref(),
            Some(resolved.as_path()),
            "runtime-derived profile must carry the resolved executable; got {:?}",
            derived
        );
    }

    /// End-to-end pin: on a Windows host, `preferred_profiles` selects
    /// the `cline-windows` variant (rank 0) over the bare `cline` row
    /// (rank 1), and the chosen profile carries the executable the
    /// resolver filled in. The canonical-id rewrite path renames
    /// `id` back to the bare `cline` while keeping `runtime` /
    /// `executable`, so we assert on the latter two.
    #[test]
    fn preferred_profiles_preserves_executable_on_windows_runtime_variant() {
        use crate::agent::provider::Platform;
        use crate::models::EnvType;
        let resolved = PathBuf::from("/Users/me/.npm/cline.cmd");
        // Bare `cline` (PATH-resolvable) + `cline-windows` synthesised
        // from it via `runtime_profile`. The Windows variant wins on a
        // Windows host; the resolved path must survive both the
        // synthesis and the canonical-id rewrite.
        let mut profiles = vec![cline_profile("cline", Some(resolved.clone()))];
        let derived = super::runtime_profile(&profiles[0], EnvType::Windows);
        profiles.push(derived);
        let chosen = super::preferred_profiles(&profiles, Platform::Windows, None);
        let cline_row = chosen.iter().find(|p| p.harness == "cline").unwrap();
        assert_eq!(
            cline_row.runtime,
            Some(EnvType::Windows),
            "Windows-runtime variant must win on a Windows host; got {:?}",
            chosen
        );
        assert_eq!(
            cline_row.executable.as_deref(),
            Some(resolved.as_path()),
            "the Windows-runtime variant must carry the resolved executable"
        );
    }

    /// Picker-visible-but-spawn-fails regression: the detected profile must
    /// carry the resolved absolute executable path, so a GUI-launched app
    /// (restricted process PATH) spawns the discovered binary instead of a
    /// bare stem its PATH cannot resolve.
    #[test]
    fn detected_binary_records_resolved_executable() {
        let path_dirs = dirs(&["/usr/local/bin", "/usr/bin"]);
        let exists = fake_fs(&["/usr/local/bin/claude"]);
        let profiles = detect_profiles(&path_dirs, &[""], None, &exists);
        assert_eq!(
            profiles.len(),
            2,
            "Claude Code and Claude Cloud share the CLI"
        );
        assert_eq!(
            profiles[0].executable.as_deref(),
            Some(std::path::Path::new("/usr/local/bin/claude"))
        );
    }

    /// A `~/.local/bin` install invisible to the GUI process PATH is found
    /// once the supplemental user bin dirs join the search path -- the macOS
    /// `~/.local/bin` half of the picker-visible-but-spawn-fails report.
    #[test]
    fn supplemental_user_bin_dirs_cover_gui_missing_cli_dirs() {
        let home = PathBuf::from("/home/me");
        let mut path_dirs = dirs(&["/usr/bin"]);
        path_dirs.extend(super::supplemental_user_bin_dirs(Some(&home)));
        assert!(
            path_dirs
                .iter()
                .any(|d| d == &home.join(".local").join("bin")),
            "~/.local/bin must be on the enriched search path"
        );
        let exists = fake_fs(&["/home/me/.local/bin/claude"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["claude", "claude-cloud"]
        );
        assert_eq!(
            profiles[0].executable.as_deref(),
            Some(std::path::Path::new("/home/me/.local/bin/claude"))
        );
    }

    /// Config-dir-only installs still surface in the picker but carry no
    /// executable -- the spawn path re-resolves the bare stem at launch.
    #[test]
    fn config_dir_only_leaves_executable_unset() {
        let path_dirs = dirs(&["/usr/bin"]);
        let home = PathBuf::from("/home/me");
        let exists = fake_fs(&["/home/me/.claude"]);
        let profiles = detect_profiles(&path_dirs, &[""], Some(&home), &exists);
        assert_eq!(profiles.len(), 1);
        assert!(profiles[0].executable.is_none());
    }

    /// NVM-managed Node shims (`~/.nvm/versions/node/*/bin`) join the search
    /// path -- the NVM half of the report. Hermetic over a real temp home
    /// keyed on the process id, mirroring
    /// `detect_profiles_against_a_real_temp_filesystem`.
    #[test]
    fn nvm_shim_bins_join_the_search_path() {
        let root = std::env::temp_dir().join(format!("bm-nvm-test-{}", std::process::id()));
        let shim = root
            .join(".nvm")
            .join("versions")
            .join("node")
            .join("v22.0.0")
            .join("bin");
        std::fs::create_dir_all(&shim).unwrap();
        let found = super::nvm_bin_dirs(Some(&root));
        assert_eq!(found, vec![shim]);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Multiple NVM versions resolve newest-first: `read_dir` order is
    /// filesystem-dependent, so entries are sorted by version descending for
    /// deterministic resolution. Hermetic temp home with its own
    /// process-keyed root (see `nvm_shim_bins_join_the_search_path`).
    #[test]
    fn nvm_shim_bins_order_newest_version_first() {
        let root = std::env::temp_dir().join(format!("bm-nvm-order-test-{}", std::process::id()));
        for version in ["v18.20.0", "v22.11.0", "v20.18.0"] {
            std::fs::create_dir_all(
                root.join(".nvm")
                    .join("versions")
                    .join("node")
                    .join(version)
                    .join("bin"),
            )
            .unwrap();
        }
        let found = super::nvm_bin_dirs(Some(&root));
        let versions: Vec<_> = found
            .iter()
            .filter_map(|bin| {
                bin.parent()
                    .and_then(|dir| dir.file_name())
                    .map(|name| name.to_string_lossy().into_owned())
            })
            .collect();
        assert_eq!(versions, vec!["v22.11.0", "v20.18.0", "v18.20.0"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Windows npm-prefix regression (review round 1): the prefix holds an
    /// unrunnable extensionless POSIX script beside the real shim. Given both
    /// `codex` and `codex.cmd`, resolution must select `codex.cmd` --
    /// neither PowerShell (`& '...\npm\codex'`) nor `CreateProcess` can
    /// run the extensionless file.
    #[test]
    #[cfg(windows)]
    fn windows_npm_prefix_prefers_cmd_over_extensionless_shim() {
        let path_dirs = dirs(&["C:/Users/me/AppData/Roaming/npm"]);
        let exists = fake_fs(&[
            "C:/Users/me/AppData/Roaming/npm/codex",
            "C:/Users/me/AppData/Roaming/npm/codex.cmd",
        ]);
        let profiles = detect_profiles(&path_dirs, &["", ".EXE", ".CMD"], None, &exists);
        assert_eq!(
            profiles.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["codex"]
        );
        // The recorded path echoes the matched extension's own casing,
        // joined with the platform separator -- compare against the same
        // join rather than a hardcoded string.
        assert_eq!(
            profiles[0].executable.as_deref(),
            Some(
                PathBuf::from("C:/Users/me/AppData/Roaming/npm")
                    .join("codex.CMD")
                    .as_path()
            )
        );
    }
}

#[cfg(test)]
#[path = "opencode_detection_tests.rs"]
mod opencode_detection_tests;
