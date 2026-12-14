//! Host-path conversion between the session-internal path forms and the
//! host-native form.
//!
//! This module is the **only** place in the Buildmesh tree that builds
//! `\\wsl$\...` UNC strings — the CLAUDE.md hard rule is structurally
//! enforced here, not by convention.
//!
//! It also owns the [`ResolvedPath`] machinery: the trio of `host_path` /
//! `spawn_path` / `raw_path` plus the [`Environment`] classification that
//! callers need to drive spawn commands, file operations, and filesystem
//! subscriptions on Windows / WSL hybrid hosts.
//!
//! ## Why a separate module from environment
//!
//! [`crate::env::Environment`] (in `environment.rs`) answers "what
//! environment are we in?". This module answers "given that environment, how
//! do I rewrite a path so the host tools can open it?". Splitting them keeps
//! detection silent on path conversion and conversion silent on detection —
//! a future change to either can't silently drag the other along.
//!
//! ## Adding a new path conversion
//!
//! Every `\\wsl$\`-shaped string and every `/mnt/c/` rewrite lands here, no
//! exceptions. The `.claude/hooks/guard-antipatterns.mjs` lint enforces this
//! for Windows-style paths via `// allow-wsl-path` per-line escape — that's
//! the side of the rule, this module is the open side.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};

use crate::models::{AgentNode, EnvType, SessionStatus};

use super::{current_env, Environment};

pub(crate) fn is_windows_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\'))
        || path.starts_with("\\\\")
        || path.starts_with("//wsl")
}

/// Cached startup mappings keep node resolution free of subprocesses.
pub(crate) fn windows_path_from_wsl(path: &str) -> String {
    if is_windows_path(path) {
        return path.to_string();
    }
    if let Some(mounts) = WSL_DRIVE_MOUNTS.get() {
        for (drive, mount) in mounts {
            if let Some(tail) = path.strip_prefix(mount.trim_end_matches('/')) {
                if tail.is_empty() || tail.starts_with('/') {
                    return format!(
                        "{}:\\{}",
                        drive.to_ascii_uppercase(),
                        tail.trim_start_matches('/').replace('/', "\\")
                    );
                }
            }
        }
    } else if path.len() >= 6
        && path.starts_with("/mnt/")
        && path.as_bytes()[5].is_ascii_lowercase()
        && (path.len() == 6 || path.as_bytes()[6] == b'/')
    {
        let drive = (path.as_bytes()[5] as char).to_ascii_uppercase();
        let tail = &path[6..];
        return format!(
            "{}:\\{}",
            drive,
            tail.trim_start_matches('/').replace('/', "\\")
        );
    }
    let distro = std::env::var("WSL_DISTRO_NAME").unwrap_or_default();
    format!(
        "\\\\wsl.localhost\\{}\\{}",
        distro,
        path.trim_start_matches('/').replace('/', "\\")
    )
}

static WSL_DRIVE_MOUNTS: std::sync::OnceLock<Vec<(char, String)>> = std::sync::OnceLock::new();

const HOST_PATH_CACHE_CAPACITY: usize = 1024;

#[derive(Debug)]
struct HostPathCache {
    entries: Mutex<HashMap<String, (u64, String)>>,
    generation: AtomicU64,
    capacity: usize,
}

impl HostPathCache {
    fn new(capacity: usize) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
            capacity,
        }
    }

    fn lock_entries(&self) -> MutexGuard<'_, HashMap<String, (u64, String)>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn get_or_compute(&self, path: &str, compute: impl FnOnce() -> String) -> String {
        let generation = self.generation.load(Ordering::SeqCst);
        if let Some((cached_generation, hit)) = self.lock_entries().get(path) {
            if *cached_generation == generation {
                return hit.clone();
            }
        }
        let value = compute();
        let mut entries = self.lock_entries();
        if self.generation.load(Ordering::SeqCst) == generation {
            if entries.len() >= self.capacity && !entries.contains_key(path) {
                entries.clear();
            }
            entries.insert(path.to_string(), (generation, value.clone()));
        }
        value
    }

    fn clear(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.lock_entries().clear();
    }
}

static HOST_PATH_CACHE: LazyLock<HostPathCache> =
    LazyLock::new(|| HostPathCache::new(HOST_PATH_CACHE_CAPACITY));

pub(crate) fn clear_to_host_path_cache() {
    HOST_PATH_CACHE.clear();
}

/// Installed by the startup guest probe. Path resolution itself remains free
/// of subprocesses and filesystem access, including callers holding a DB row.
pub(crate) fn set_wsl_drive_mounts(mounts: Vec<(char, String)>) {
    if WSL_DRIVE_MOUNTS.set(mounts).is_ok() {
        clear_to_host_path_cache();
    }
}

// ── Path-conversion primitives ─────────────────────────────────────────────

/// Convert a Windows-style path to its WSL `/mnt/<drive>/...` form (issue
/// #1226). Two input shapes are recognised:
///
/// - `<Drive>:\...` or `<Drive>:/...` — Windows drive-letter path
///   (e.g. `D:\Code\MyRepo` → `/mnt/d/Code/MyRepo`).
/// - `/<letter>/...` or `/<letter>` — Git-Bash drive style (what an MSYS git
///   writes into worktree link files, e.g. `/f/src/repo` → `/mnt/f/src/repo`).
///
/// Generic over the drive letter (the old `to_spawn_path` only knew `C:`, so
/// `D:\code\proj` silently fell through unchanged and WSL spawns landed in
/// `/mnt/c` — a different drive), and preserves case on the path body
/// (lowercases ONLY the drive letter so a case-sensitive DrvFs mount under
/// `/mnt/c/Code/MyRepo` still resolves — the old `to_lowercase()` munged
/// every directory name).
///
/// Other inputs — POSIX paths (`/home/...`, `/mnt/...`, `/usr/...`),
/// UNC (`\\wsl$\...`), relative paths, anything else — pass through
/// unchanged. WSL cannot open `\\server\share` UNC form, so UNC strings
/// are NOT silently rewritten into `//server/share` (the old
/// `convert_link_path_for_env` in `git/worktree/mod.rs` did exactly that
/// and produced unopenable paths; consolidating through this function
/// removes both the bug and the duplicate converter that violated the
/// CLAUDE.md hard rule).
///
/// Single source of truth for the Windows→WSL drive rewrite; both
/// `to_spawn_path` (the spawn-time path) and the worktree link-file
/// sanitizer (`git::worktree::convert_link_path_for_env`) delegate here.
pub(crate) fn windows_to_wsl(path: &str) -> String {
    let bytes = path.as_bytes();

    // Git-Bash style: /<letter>... — single-letter first segment, so it
    // never collides with real POSIX paths (/mnt/, /home/, /usr/, /var/...).
    // Require either the bare drive (`/<letter>`) or a separator at byte 2
    // (`/<letter>/...`); anything else (`/usr/...`) is a normal Unix path.
    if bytes.len() >= 2 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() {
        let is_bare_drive = bytes.len() == 2;
        let is_drive_with_sep = bytes.len() >= 3 && bytes[2] == b'/';
        if is_bare_drive || is_drive_with_sep {
            let drive_lc = (bytes[1] as char).to_ascii_lowercase();
            return rewrite_with_drive(&path[2..], drive_lc);
        }
    }

    // Windows drive-letter: <Drive>:\... or <Drive>:/...
    // Byte-level check — no `find(':')` scan and no intermediate String.
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/' || bytes[2] == b'\\')
    {
        let drive_lc = (bytes[0] as char).to_ascii_lowercase();
        return rewrite_with_drive(&path[2..], drive_lc);
    }

    path.to_string()
}

/// Build `/mnt/<drive><body>` with one allocation. Replaces ASCII
/// backslashes with forward slashes char-by-char so multi-byte UTF-8
/// sequences in the path body are preserved byte-for-byte (a byte-iter
/// `push(b as char)` would split them and produce invalid UTF-8).
fn rewrite_with_drive(body: &str, drive_lc: char) -> String {
    if let Some(mount) = WSL_DRIVE_MOUNTS
        .get()
        .and_then(|mounts| mounts.iter().find(|(drive, _)| *drive == drive_lc))
    {
        return format!(
            "{}{}",
            mount.1.trim_end_matches('/'),
            body.replace('\\', "/")
        );
    }
    // Exact size: "/mnt/" (5) + drive char + body bytes (backslashes stay
    // single-byte when replaced with forward slashes — same UTF-8 width).
    let mut out = String::with_capacity(5 + drive_lc.len_utf8() + body.len());
    out.push_str("/mnt/");
    out.push(drive_lc);
    for c in body.chars() {
        out.push(if c == '\\' { '/' } else { c });
    }
    out
}

/// Convert a session path to the correct form for spawning commands
/// WSL paths are stored as Unix paths internally, Windows paths as Windows paths.
/// Stored paths are always the RAW form (see `resolve_raw_path`), so a host
/// UNC string should not reach this function — normalize back to POSIX at
/// the storage boundary instead (issue #1519). When one does (issue #1227:
/// a mesh row stores `\\wsl.localhost\Debian\...` from Windows 11 discovery,
/// or the legacy `\\wsl$\...`), normalise to the in-WSL POSIX form here so
/// the WSL agent gets a path it can `cd` into instead of a meaningless UNC.
pub fn to_spawn_path(path: &Path) -> PathBuf {
    // UNC → POSIX rewrite runs on every call but is zero-alloc on the
    // non-UNC hot path (`normalize_unc_to_wsl` returns `Cow::Borrowed`).
    if let std::borrow::Cow::Owned(normalized) = normalize_unc_to_wsl(&path.to_string_lossy()) {
        return PathBuf::from(normalized);
    }
    match current_env() {
        Environment::Wsl => {
            // All WSL-arm shapes funnel through `windows_to_wsl`, which
            // recognises Windows drive paths (`D:\Code\MyRepo`),
            // Git-Bash drive style (`/f/src/repo`), and passes through
            // POSIX paths (`/home/...`, `/mnt/...`, `/usr/...`). The
            // previous short-circuit on `starts_with('/')` here
            // accidentally dropped Git-Bash paths — they never reached
            // the rewrite, so WSL spawns landed in `/f/src/repo` which
            // doesn't exist (issue #1226 review).
            PathBuf::from(windows_to_wsl(path.to_string_lossy().as_ref()))
        }
        Environment::Windows => path.to_path_buf(),
    }
}

/// Determine the environment for a given session path
pub fn env_for_path(path: &Path) -> Environment {
    // WSL only exists on a Windows host. On macOS and native Linux every path is
    // host-native, so a `/home/...` or `/mnt/...` path must NOT be classified as
    // WSL — doing so on Linux would route spawns through `wsl.exe` and rewrite
    // paths to bogus `\\wsl$\...` UNC form. (`Environment::Windows` is the
    // "native host, no translation" variant here, despite the name.)
    if !cfg!(target_os = "windows") {
        return Environment::Windows;
    }

    let path_str = path.to_string_lossy().to_lowercase();

    // WSL detection: paths starting with /mnt/, /home/, the legacy `\\wsl$\`
    // UNC, or Windows 11+'s canonical `\\wsl.localhost\` UNC. The `.localhost`
    // form is the RFC 1738 hostname for the per-distro root and is what
    // Windows 11's own UNC provider emits; omitting it silently misroutes a
    // WSL mesh to the Windows code path (issue #1227).
    //
    // The forward-slash `//wsl.localhost/` variant is checked alongside the
    // backslash form because external tools (POSIX path emitters, some
    // discovery inputs) normalise separators before handing the string to
    // us — the `normalize_unc_to_wsl` rewrite accepts either.
    if path_str.starts_with("/mnt/")
        || path_str.starts_with("/home/")
        || path_str.starts_with("\\\\wsl$")
        || path_str.starts_with("\\\\wsl.localhost")
        || path_str.starts_with("//wsl.localhost")
    {
        Environment::Wsl
    } else {
        Environment::Windows
    }
}

/// Convert a path from session internal form to host-readable form
/// (e.g., /home/user -> \\wsl$\Ubuntu\home\user, /mnt/c/Users -> C:\Users, /c/Users -> C:\Users).
/// A Windows host UNC (`\\wsl$\<distro>\...` or the Windows 11+ canonical
/// `\\wsl.localhost\<distro>\...`, issue #1227) is already a host path, so
/// the `\\`-prefixed input is returned unchanged — both forms keep their
/// distro embedded rather than being rewritten to the default distro.
pub fn to_host_path(path: &str) -> String {
    HOST_PATH_CACHE.get_or_compute(path, || to_host_path_with_distro(path, default_wsl_distro))
}

/// The live distro lookup behind [`to_host_path`]. Reading the cached
/// `Lazy` can force a `wsl.exe -l -v` spawn, so it stays behind a closure
/// that only the UNC branches call.
fn default_wsl_distro() -> Option<String> {
    super::environment::get_default_wsl_distro()
}

/// Injectable core of [`to_host_path`] (issue #2082): the distribution name
/// is a parameter rather than a live probe, so the WSL to UNC translation is
/// testable on a Windows host that has no running distribution. `distro` is
/// only consulted by the branches that build a `\\wsl$\…` UNC path, and it
/// resolves lazily, so the ordinary `/mnt/…` and drive-letter arms never
/// spawn `wsl.exe`.
pub(crate) fn to_host_path_with_distro<F: FnOnce() -> Option<String>>(
    path: &str,
    distro: F,
) -> String {
    // Only a Windows host has a WSL filesystem to translate into (`\\wsl$\...`
    // UNC paths, drive letters). On macOS and native Linux the path is already
    // host-native, so return it unchanged — otherwise a normal Linux
    // `/home/...` path would be rewritten to a `\\wsl$\...` UNC path that no
    // git2/file op on that host can open.
    if !cfg!(target_os = "windows") {
        if super::is_wsl_host() && is_windows_path(path) {
            let normalized = normalize_unc_to_wsl(path);
            if normalized != path {
                let parts: Vec<_> = path
                    .split(['\\', '/'])
                    .filter(|part| !part.is_empty())
                    .collect();
                if !parts.get(1).is_some_and(|distro| {
                    std::env::var("WSL_DISTRO_NAME")
                        .is_ok_and(|current| distro.eq_ignore_ascii_case(&current))
                }) {
                    return path.to_string();
                }
            }
            return windows_to_wsl(&normalized);
        }
        return path.to_string();
    }

    if let Some(mounts) = WSL_DRIVE_MOUNTS.get() {
        for (drive, mount) in mounts {
            if let Some(tail) = path.strip_prefix(mount.trim_end_matches('/')) {
                if tail.is_empty() || tail.starts_with('/') {
                    return format!("{}:{}", drive.to_ascii_uppercase(), tail.replace('/', "\\"));
                }
            }
        }
    }

    if path.starts_with('/') {
        if let Some(after_mnt) = path.strip_prefix("/mnt/") {
            // /mnt/c/Users -> C:\Users
            //
            // Guards (issue #1226):
            // - The bare prefix `/mnt/` (no drive letter) used to reach
            //   `path[6..]` and panic with "byte index 6 out of bounds".
            //   The branches below it had length guards; this one was
            //   missed. A typo'd mesh path here crashed whatever thread
            //   resolved it — return input unchanged instead.
            // - The first byte after `/mnt/` must be an ASCII letter; a
            //   `/mnt/foo` (no drive) or `/mnt/123` (numeric) is malformed
            //   and the safe answer is "not a Windows path".
            // - The drive letter must be followed by end-of-string or a
            //   separator; `/mnt/cfoo` is not a Windows mount, so refuse
            //   rather than produce a garbage `Cfoo:` path.
            if after_mnt.is_empty() || !after_mnt.as_bytes()[0].is_ascii_alphabetic() {
                return path.to_string();
            }
            let drive = (after_mnt.as_bytes()[0] as char).to_ascii_uppercase();
            let tail = &after_mnt[1..];
            if tail.is_empty() {
                // Bare drive `/mnt/c` -> `C:`
                return format!("{}:", drive);
            }
            if !tail.starts_with('/') {
                return path.to_string();
            }
            format!("{}:{}", drive, tail.replace('/', "\\"))
        } else if path.starts_with("/home/") {
            // /home/user -> \\wsl$\Ubuntu\home\user
            let distro = distro().unwrap_or_else(|| "Ubuntu".to_string());
            format!("\\\\wsl$\\{}{}", distro, path.replace('/', "\\"))
        } else if path.len() >= 2
            && path.as_bytes()[0] == b'/'
            && path.as_bytes()[1].is_ascii_alphabetic()
            && (path.len() == 2 || path.as_bytes()[2] == b'/')
        {
            // Handle Git-Bash style `/c/Users/...` or bare `/c`
            // (byte-level — no `unwrap`, matches `windows_to_wsl`'s style).
            let drive = (path.as_bytes()[1] as char).to_ascii_uppercase();
            let tail = &path[2..];
            format!("{}:{}", drive, tail.replace('/', "\\"))
        } else if path == "/root" || path.starts_with("/root/") {
            let distro = distro().unwrap_or_else(|| "Ubuntu".to_string());
            format!("\\\\wsl$\\{}{}", distro, path.replace('/', "\\"))
        } else {
            path.to_string()
        }
    } else {
        path.to_string()
    }
}

/// Convert a path using the selected harness runtime's native syntax into a
/// path the current Buildmesh process can read. A WSL Codex home may be
/// relocated outside `/home` or `/root` (for example `/var/lib/codex`), so the
/// runtime-aware form extends the general conversion with the distro UNC
/// fallback for arbitrary absolute guest paths.
pub(crate) fn to_host_path_for_runtime(path: &str, env_type: EnvType) -> String {
    let host = to_host_path(path);
    if cfg!(target_os = "windows")
        && env_type == EnvType::Wsl
        && path.starts_with('/')
        && host == path
    {
        let distro =
            super::environment::get_default_wsl_distro().unwrap_or_else(|| "Ubuntu".to_string());
        format!("\\\\wsl$\\{}{}", distro, path.replace('/', "\\"))
    } else {
        host
    }
}

/// The host-accessible Codex rollout directory for an agent environment.
/// CLI-home selection belongs to `environment`; this module owns the WSL path
/// conversion needed before the host reads that directory.
pub(crate) fn codex_sessions_dir(env_type: EnvType, spawn_path: &str) -> Option<PathBuf> {
    let home = super::environment::codex_dir_for_env(env_type, spawn_path)?;
    match env_type {
        EnvType::Windows => Some(home.join("sessions")),
        EnvType::Wsl | EnvType::WindowsInterop => Some(
            PathBuf::from(to_host_path_for_runtime(&home.to_string_lossy(), env_type))
                .join("sessions"),
        ),
    }
}

/// The host-accessible Command Code projects root for an agent environment
/// (`<home>/.commandcode/projects`). WSL homes are converted to host-readable
/// paths by the shared environment path module. Per-project slug formatting
/// lives with the transcript format (`transcript_reader::commandcode_project_slug`);
/// this module only owns the environment boundary (home lookup + WSL translation).
pub(crate) fn commandcode_projects_dir(env_type: EnvType, spawn_path: &str) -> Option<PathBuf> {
    let home = super::environment::commandcode_dir_for_env(env_type, spawn_path)?;
    match env_type {
        EnvType::Windows => Some(home.join("projects")),
        EnvType::Wsl | EnvType::WindowsInterop => {
            Some(PathBuf::from(to_host_path(&home.to_string_lossy())).join("projects"))
        }
    }
}

/// The host-accessible Antigravity brain directory for an agent environment
/// (`<agy-home>/brain`, one subdirectory per conversation). CLI-home
/// selection belongs to `environment`; this module owns the WSL path
/// conversion needed before the host reads that directory (issue #1499).
pub(crate) fn agy_brain_dir_for_env(env_type: EnvType, spawn_path: &str) -> Option<PathBuf> {
    let home = super::environment::agy_dir_for_env(env_type, spawn_path)?;
    match env_type {
        EnvType::Windows => Some(home.join("brain")),
        EnvType::Wsl | EnvType::WindowsInterop => {
            Some(PathBuf::from(to_host_path(&home.to_string_lossy())).join("brain"))
        }
    }
}

/// The host-accessible Antigravity summaries database beside its brain root.
/// Keep the database's sibling path in the environment module so callers and
/// tests pass the external store explicitly instead of deriving it from an
/// assumed brain path shape.
pub(crate) fn agy_summaries_db_for_env(env_type: EnvType, spawn_path: &str) -> Option<PathBuf> {
    let brain_dir = agy_brain_dir_for_env(env_type, spawn_path)?;
    Some(brain_dir.parent()?.join("conversation_summaries.db"))
}

/// Normalize a raw path that may be a WSL UNC path (`\\wsl$\<distro>\...` or
/// the Windows 11+ canonical `\\wsl.localhost\<distro>\...`, and their
/// forward-slash variants) into WSL spawn form (`/...`). Non-UNC paths are
/// returned unchanged (borrowed — no allocation on the hot path).
///
/// Command Code runs inside WSL with cwd `/home/user/repo` and slugs that
/// form, but Buildmesh may hold the same mesh as a Windows host UNC path.
/// Slugging the UNC form would yield `wsl-ubuntu-home-user-repo` and silently
/// match nothing; normalize before slugging (issue #1500).
///
/// Both UNC tokens are recognised because Windows 11 emits `\\wsl.localhost\`
/// (RFC 1738 hostname `wsl.localhost`) as the canonical per-distro form, and
/// mesh rows / discovery outputs may carry either — issue #1227.
pub(crate) fn normalize_unc_to_wsl(path: &str) -> std::borrow::Cow<'_, str> {
    let bytes = path.as_bytes();
    if bytes.len() < 8 {
        return std::borrow::Cow::Borrowed(path);
    }
    let sep = |b: u8| b == b'\\' || b == b'/';
    if !sep(bytes[0]) || !sep(bytes[1]) {
        return std::borrow::Cow::Borrowed(path);
    }
    // Match the WSL UNC token + the trailing separator before the distro:
    //   `\\wsl$\<distro>\...`           — 7-byte prefix (`\\wsl$\`, includes
    //                                     trailing separator so `rest` starts
    //                                     on the distro name itself)
    //   `\\wsl.localhost\<distro>\...`  — 16-byte prefix (`\\wsl.localhost\`)
    // Both tokens are case-insensitive (Windows UNC roots are). The literal
    // `.` inside `wsl.localhost` distinguishes it from any sibling
    // `\\wsl-runner\...` UNC root. Byte layout for the `.localhost` arm:
    //   path byte 0-1: `\\`
    //   path byte 2-14: `wsl.localhost` (13 bytes — matched by `bytes.get(2..15)`)
    //   path byte 15: separator (`\` or `/`, matched by `bytes.get(15)`)
    //   `prefix_len = 16` because it includes bytes 0..15 (the trailing `\\`).
    let prefix_len: usize = if bytes
        .get(2..6)
        .is_some_and(|s| s.eq_ignore_ascii_case(b"wsl$"))
        && bytes.get(6).is_some_and(|&b| sep(b))
    {
        7
    } else if bytes
        .get(2..15)
        .is_some_and(|s| s.eq_ignore_ascii_case(b"wsl.localhost"))
        && bytes.get(15).is_some_and(|&b| sep(b))
    {
        16
    } else {
        return std::borrow::Cow::Borrowed(path);
    };
    let rest = &path[prefix_len..];
    let distro_end = rest
        .find(['\\', '/'])
        .map(|i| i + prefix_len)
        .unwrap_or(path.len());
    let after = if distro_end < path.len() {
        &path[distro_end..]
    } else {
        ""
    };
    if after.is_empty() {
        return std::borrow::Cow::Owned("/".to_string());
    }
    let mut out = String::with_capacity(after.len() + 1);
    out.push('/');
    let mut last_was_slash = true;
    for c in after.chars() {
        if c == '\\' || c == '/' {
            if !last_was_slash {
                out.push('/');
                last_was_slash = true;
            }
        } else {
            out.push(c);
            last_was_slash = false;
        }
    }
    while out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    std::borrow::Cow::Owned(out)
}

/// Compare CLI-recorded working directories across Windows, WSL, and native
/// Unix path syntax. APFS/HFS+ is usually case-insensitive too.
pub fn directories_match(recorded: &str, spawn: &str) -> bool {
    let recorded = normalize_directory(recorded);
    let spawn = normalize_directory(spawn);
    if case_insensitive_fs(&recorded) || case_insensitive_fs(&spawn) {
        recorded.eq_ignore_ascii_case(&spawn)
    } else {
        recorded == spawn
    }
}

fn normalize_directory(path: &str) -> String {
    let mut normalized = path.replace('\\', "/");
    // Win32 verbatim prefix: `\\?\C:\dir` names the same directory as `C:\dir`.
    // Some harnesses record the canonicalized form — Muse's headless `exec`
    // writes `\\?\C:\…` as the session's `workspace_root` — so a raw compare
    // would miss a directory the spawn path spells plainly. `\\?\UNC\srv\share`
    // maps to the ordinary UNC form.
    if let Some(rest) = normalized.strip_prefix("//?/") {
        normalized = match rest.strip_prefix("UNC/") {
            Some(unc) => format!("//{unc}"),
            None => rest.to_string(),
        };
    }
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

fn case_insensitive_fs(path: &str) -> bool {
    cfg!(target_os = "macos") || looks_windows_volume(path)
}

fn looks_windows_volume(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() >= 2 && bytes[1] == b':')
        || path.starts_with("//")
        || (path.len() >= 7
            && path
                .get(..5)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("/mnt/"))
            && path.as_bytes().get(6) == Some(&b'/'))
}

// ── ResolvedPath — high-level path resolution for agent operations ─────────

/// A fully-resolved set of paths for an agent node, ready for use by callers
/// without needing to compose env detection + host conversion + worktree logic.
#[derive(Debug, Clone)]
pub struct ResolvedPath {
    /// Host-accessible path for file system operations (e.g. Windows UNC path for WSL,
    /// or native path on macOS/Windows).
    pub host_path: String,
    /// Path to use as CWD when spawning agent/shell processes.
    pub spawn_path: String,
    /// The input `base_path`, optionally with a `/`-separated
    /// `.claude/worktrees/{trimmed_name}` appended for a Worktree Node. The
    /// "raw" form is input-pass-through — `node.path` is whatever was stored
    /// in the DB (POSIX `/home/...`, Windows native `C:\...`, or WSL UNC
    /// `\\wsl$\...`), and the worktree subdir is appended with `/` regardless
    /// of host. This is the input to `to_host_path` / `to_spawn_path` and
    /// the form the frontend's `getNodeGitPath` (in `src/lib/paths.ts`)
    /// mirrors for the GIT_CHANGED subscription. Exposed so callers like
    /// `file_watcher` can stop re-spelling the worktree rule and consume
    /// the single canonical authority (issue #409).
    pub raw_path: String,
    /// The detected environment type for this path.
    pub env_type: EnvType,
}

/// Resolve an already-computed raw path into host/spawn/env forms.
/// Single tail shared by `resolve_agent_path` (legacy layout) and the
/// configurable-directory path (issue #1519) — the only difference is
/// how `raw_path` was built; the env detection + host conversion is
/// identical so every consumer agrees on the same directory.
pub fn resolve_raw_path(raw_path: &str) -> ResolvedPath {
    // Detect environment from the effective path
    let path_buf = PathBuf::from(raw_path);
    let env_internal = env_for_path(&path_buf);
    let env_type = EnvType::from(env_internal);

    // On macOS and native Linux, paths are always host-native — no WSL
    // conversion needed. Only a Windows host translates based on the detected
    // environment (WSL agents need `\\wsl$\...` host paths + `/mnt/...` spawn
    // paths).
    let (host_path, spawn_path) = if !cfg!(target_os = "windows") {
        (raw_path.to_string(), raw_path.to_string())
    } else {
        let host = to_host_path(raw_path);
        let spawn = to_spawn_path(&path_buf).to_string_lossy().to_string();
        (host, spawn)
    };

    ResolvedPath {
        host_path,
        spawn_path,
        raw_path: raw_path.to_string(),
        env_type,
    }
}

/// Resolve the working directory for an agent node, accounting for worktree
/// layout and environment differences.
///
/// - `base_path`: The agent node's stored `path` field (project root).
/// - `worktree_name`: If set, the worktree subdirectory name under
///   `{base_path}/.claude/worktrees/{name}`.
///
/// Returns a `ResolvedPath` with host, spawn, and env fields populated.
///
/// Legacy layout for nodes without a persisted worktree path. New nodes
/// go through `resolve_agent_path_in_dir` with the effective directory.
pub fn resolve_agent_path(base_path: &str, worktree_name: Option<&str>) -> ResolvedPath {
    // Compute the effective path (with worktree if applicable)
    // NOTE: intentionally does NOT trim `worktree_name` here — the
    // canonical trim lives in `worktree_segment` / `node_working_path`.
    // Direct callers pass already-trimmed values; keeping the raw
    // `is_empty` gate preserves the byte-for-byte legacy contract the
    // `env::mod` regression pins assert.
    let raw_path = match worktree_name {
        Some(wt_name) if !wt_name.is_empty() => {
            format!("{}/.claude/worktrees/{}", base_path, wt_name)
        }
        _ => base_path.to_string(),
    };

    resolve_raw_path(&raw_path)
}

// ── Configurable Worktree Node directories (issue #1519) ────────────────────

/// Default worktree container dir name under the Mesh root when neither
/// the Mesh override nor the application default is set.
pub const DEFAULT_WORKTREE_DIR_NAME: &str = ".worktrees";

/// Trim raw user input for a `worktree_directory` setting and collapse
/// blank to `None` (inherit/default). No shell-variable or `~` expansion —
/// values are stored verbatim and joined literally at resolution time.
pub fn normalize_worktree_directory(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// True for a Windows drive-relative path: a single leading backslash with no
/// second (`\foo\bar` resolves against the current drive's root — it is
/// neither a usable absolute nor a mesh-relative path, so validation
/// rejects it outright instead of joining it onto the Mesh root and
/// landing on the drive root).
pub fn is_drive_relative_worktree_path(p: &str) -> bool {
    let bytes = p.trim().as_bytes();
    bytes.len() >= 2 && bytes[0] == b'\\' && bytes[1] != b'\\'
}

/// Characters no path segment may contain. The list is the Windows
/// forbidden set (`/` and `\` are the separators, handled separately);
/// POSIX forbids only `/`+NUL, so satisfying Windows keeps both hosts
/// safe. `~` and `$` are deliberately allowed — shell variables and
/// `~` are stored literally, never expanded.
const FORBIDDEN_WORKTREE_SEGMENT_CHARS: &[char] = &[':', '*', '?', '"', '<', '>', '|'];

/// Validate + normalize a RELATIVE `worktree_directory` value (shared by the
/// per-Mesh and application-default write paths). Leading/trailing
/// separators are stripped; every remaining segment must be non-empty (no
/// `a//b`) and must not be `.` / `..` (no escaping the Mesh root — rejects
/// `..`, `../..`, `../../etc`, `.`, and `sub/../..` alike) nor contain
/// forbidden characters. Returns the canonical stored form.
pub fn normalize_relative_worktree_dir(value: &str) -> Result<String, String> {
    let stripped = value.trim().trim_matches(['/', '\\']);
    if stripped.is_empty() {
        return Err(format!(
            "worktree directory '{value}' resolves to nothing — use a relative path like 'worktrees' or clear it to inherit"
        ));
    }
    let mut cleaned: Vec<&str> = Vec::new();
    for seg in stripped.split(['/', '\\']) {
        if seg.is_empty() {
            return Err(format!(
                "worktree directory '{value}' contains an empty segment (consecutive separators) — use a path like 'worktrees/sub'"
            ));
        }
        if seg == "." || seg == ".." {
            return Err(format!(
                "worktree directory '{value}' must stay inside the mesh — '.' and '..' segments are not allowed (got '{seg}')"
            ));
        }
        if let Some(bad) = seg
            .chars()
            .find(|c| FORBIDDEN_WORKTREE_SEGMENT_CHARS.contains(c))
        {
            return Err(format!(
                "worktree directory '{value}' contains forbidden character '{bad}' — use letters, numbers, '-', '_', or '.'"
            ));
        }
        cleaned.push(seg);
    }
    Ok(cleaned.join("/"))
}

/// True when `p` is an absolute path in either host environment:
/// POSIX `/...`, Windows drive `C:\` / `C:/`, or UNC `\\...`.
/// Relative values (including `~/...` and `$HOME/...`, which are NOT
/// expanded per the issue) return false and resolve from the Mesh root.
/// Drive-relative `\foo` (see [`is_drive_relative_worktree_path`]) is NOT
/// absolute — validation rejects it before it can reach resolution.
pub fn is_absolute_worktree_path(p: &str) -> bool {
    let t = p.trim();
    if t.is_empty() {
        return false;
    }
    if t.starts_with('/') {
        return true;
    }
    if t.starts_with("\\\\") || t.starts_with("//") {
        return true;
    }
    let bytes = t.as_bytes();
    if bytes.len() >= 3 && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/') {
        return true;
    }
    // Bare `C:` (no slash) is a drive-relative path on Windows, not an
    // absolute one — treat as relative so it joins from the Mesh root
    // rather than silently resolving to the drive's CWD.
    false
}

/// Effective worktree container directory (raw form) for a Mesh.
///
/// Precedence: Mesh override → application default → `.worktrees`
/// under the Mesh root. Relative values join from `mesh_path` with `/`
/// (matching the legacy `format!` spelling); absolute values are used with
/// trailing separators trimmed so `<dir>/<name>` never doubles up — the
/// same normalization [`validate_worktree_directory`] stores. Inputs are
/// trimmed; blank collapses to inherit/default. No shell/`~` expansion.
pub fn effective_worktree_dir_raw(
    mesh_path: &str,
    mesh_setting: Option<&str>,
    app_setting: Option<&str>,
) -> String {
    let chosen = normalize_worktree_directory(mesh_setting)
        .or_else(|| normalize_worktree_directory(app_setting));
    // A trailing separator on the stored root (e.g. from a CLI import)
    // must not produce `root//dir` — strip once here and in the
    // frontend mirror (`getEffectiveWorktreeDir`) so both spellings agree.
    let root = mesh_path.trim_end_matches(['/', '\\']);
    let root = if root.is_empty() { mesh_path } else { root };
    match chosen {
        None => format!("{}/{}", root, DEFAULT_WORKTREE_DIR_NAME),
        Some(dir) => {
            if is_absolute_worktree_path(&dir) {
                let trimmed = dir.trim_end_matches(['/', '\\']);
                if trimmed.is_empty() {
                    format!("{}/{}", root, DEFAULT_WORKTREE_DIR_NAME)
                } else {
                    trimmed.to_string()
                }
            } else {
                // Values reaching here passed `normalize_relative_worktree_dir`
                // at the write boundary (no leading/trailing separators, no
                // `.`/`..`/empty segments); trim defensively so a legacy row
                // still joins to exactly one separator.
                let trimmed_dir = dir.trim_matches(['/', '\\']);
                if trimmed_dir.is_empty() {
                    format!("{}/{}", root, DEFAULT_WORKTREE_DIR_NAME)
                } else {
                    format!("{}/{}", root, trimmed_dir)
                }
            }
        }
    }
}

/// Effective raw path for one Worktree Node: `<effective_dir>/<trimmed_name>`.
/// `effective_dir_raw` comes from `effective_worktree_dir_raw`; `node_name`
/// is trimmed and must be non-empty (callers gate on `worktree_segment`).
pub fn resolve_worktree_node_raw(effective_dir_raw: &str, node_name: &str) -> String {
    let trimmed = node_name.trim();
    let dir = effective_dir_raw.trim_end_matches(['/', '\\']);
    format!("{}/{}", dir, trimmed)
}

/// Resolve with an explicit effective directory (issue #1519).
/// `effective_dir_raw` is the container dir from
/// `effective_worktree_dir_raw`; `worktree_name` is the trimmed node slug.
/// `None`/empty resolves to the Mesh root (Root Node).
pub fn resolve_agent_path_in_dir(
    mesh_path: &str,
    effective_dir_raw: &str,
    worktree_name: Option<&str>,
) -> ResolvedPath {
    let raw_path = match worktree_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => resolve_worktree_node_raw(effective_dir_raw, name),
        None => mesh_path.to_string(),
    };
    resolve_raw_path(&raw_path)
}

/// Validate a raw `worktree_directory` input for a Mesh.
///
/// - Trim; blank → `Ok(None)` (inherit/default — clearing restores
///   inheritance).
/// - Drive-relative `\foo` → `Err` (ambiguous drive root — neither usable
///   absolute nor mesh-relative).
/// - Relative → normalized via [`normalize_relative_worktree_dir`] (no
///   `.`/`..` escape, no forbidden characters) and resolved from the root.
/// - Absolute → trailing separators trimmed, filesystem roots rejected,
///   then must resolve to the same host environment (native/Windows versus
///   WSL) as `mesh_path`, else `Err` with an actionable message naming
///   both sides and suggesting a relative path.
/// - Never expands shell variables or `~` (treated literally).
pub fn validate_worktree_directory(
    mesh_path: &str,
    value: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(trimmed) = normalize_worktree_directory(value) else {
        return Ok(None);
    };
    if is_drive_relative_worktree_path(&trimmed) {
        return Err(format!(
            "worktree directory '{trimmed}' starts with a single backslash (drive-relative) — \
             use a relative path like 'worktrees' resolved from the mesh root, or a full absolute path"
        ));
    }
    if !is_absolute_worktree_path(&trimmed) {
        return normalize_relative_worktree_dir(&trimmed).map(Some);
    }
    let normalized = trimmed.trim_end_matches(['/', '\\']).to_string();
    if normalized.is_empty() || normalized.len() == 2 && normalized.as_bytes()[1] == b':' {
        return Err(format!(
            "worktree directory '{trimmed}' must not be the filesystem root — \
             use a relative path like 'worktrees' or a dedicated folder"
        ));
    }
    let mesh_env = env_for_path(&PathBuf::from(mesh_path));
    let dir_env = env_for_path(&PathBuf::from(&normalized));
    if mesh_env != dir_env {
        let (dir_kind, mesh_kind) = match dir_env {
            super::Environment::Wsl => ("WSL", "Windows (native)"),
            super::Environment::Windows => ("Windows (native)", "WSL"),
        };
        return Err(format!(
            "worktree directory '{normalized}' is a {} path but mesh '{}' is on {} — \
             choose a path in the same environment (native/Windows versus WSL) \
             or use a relative path like 'worktrees' resolved from the mesh root",
            dir_kind, mesh_path, mesh_kind
        ));
    }
    Ok(Some(normalized))
}

/// The trimmed, non-empty worktree name iff the node runs in a worktree — the
/// single definition of "does this Agent Node have a Worktree Node dir".
///
/// `pub(crate)` so command handlers that need to validate a worktree (e.g.
/// `commands::build_run` feeding the name into `validate_worktree_exists`'s
/// git2 worktree-list compare) read the SAME trimmed value the canonical
/// resolver consumed. Re-reading `node.worktree_name` directly bypasses the
/// trim invariant; reaching for `worktree_segment` keeps it in one place.
pub(crate) fn worktree_segment(node: &AgentNode) -> Option<&str> {
    if !node.use_worktree {
        return None;
    }
    node.worktree_name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
}

/// Saved launch cwd: owned checkout plus project scope, or selected folder for
/// a non-worktree node. Mirrors `getNodeWorkingPath` in `src/lib/paths.ts`.
/// No Git discovery is needed, so saved scope survives a missing source folder.
/// Use `node_git_path` for repository queries/watcher identity and
/// `node_worktree_path` for checkout ownership/removal.
pub fn node_working_path(node: &AgentNode) -> ResolvedPath {
    let mut resolved = node_filesystem_path(node);
    if worktree_segment(node).is_some() {
        if let Some(scope) = node.project_scope.as_deref().filter(|s| !s.is_empty()) {
            resolved = resolve_raw_path(&format!(
                "{}/{scope}",
                resolved.raw_path.trim_end_matches(['/', '\\'])
            ));
        }
    }
    apply_harness_runtime(&mut resolved, node.env);
    resolved
}

/// Change only the execution view. Git and host filesystem operations keep
/// the original host/raw paths even when the CLI runs across the WSL boundary.
pub(crate) fn apply_harness_runtime(resolved: &mut ResolvedPath, runtime: EnvType) {
    resolved.env_type = runtime;
    resolved.spawn_path = match runtime {
        EnvType::Wsl => windows_to_wsl(&normalize_unc_to_wsl(&resolved.host_path)),
        EnvType::Windows => resolved.host_path.clone(),
        EnvType::WindowsInterop => windows_path_from_wsl(&resolved.host_path),
    };
}

#[cfg(test)]
mod harness_runtime_tests {
    use super::*;
    #[test]
    fn saved_scope_changes_only_cwd_across_runtime_path_shapes() {
        for (root, runtime, spawn) in [
            (
                "F:/Code/owned",
                EnvType::Windows,
                "F:/Code/owned/family/parents",
            ),
            (
                "F:/Code/owned",
                EnvType::Wsl,
                "/mnt/f/Code/owned/family/parents",
            ),
            (
                "/home/user/owned",
                EnvType::Wsl,
                "/home/user/owned/family/parents",
            ),
            (
                "/mnt/f/owned",
                EnvType::WindowsInterop,
                "F:\\owned\\family\\parents",
            ),
        ] {
            let node = AgentNode {
                path: "/missing/source".into(),
                use_worktree: true,
                worktree_name: Some("owned".into()),
                worktree_path: Some(root.into()),
                project_scope: Some("family/parents".into()),
                env: runtime,
                ..Default::default()
            };
            assert_eq!(
                node_working_path(&node).spawn_path.replace('\\', "/"),
                spawn.replace('\\', "/")
            );
            assert_eq!(node_worktree_path(&node).unwrap().raw_path, root);
            assert_eq!(node_git_path(&node).raw_path, root);
        }
        for invalid in ["../escape", "/absolute", "F:/absolute", "a\\b", "a//b"] {
            assert!(validate_project_scope(invalid).is_err(), "{invalid}");
        }
    }
    #[test]
    fn runtime_changes_execution_paths_without_moving_the_mesh() {
        let mut path = ResolvedPath {
            host_path: "F:/Code/My Repo".into(),
            raw_path: "F:/Code/My Repo".into(),
            spawn_path: "F:/Code/My Repo".into(),
            env_type: EnvType::Windows,
        };
        apply_harness_runtime(&mut path, EnvType::Wsl);
        assert_eq!(path.spawn_path, "/mnt/f/Code/My Repo");
        assert_eq!(path.env_type, EnvType::Wsl);
        assert_eq!(path.host_path, "F:/Code/My Repo");
        assert_eq!(path.raw_path, "F:/Code/My Repo");
        apply_harness_runtime(&mut path, EnvType::Windows);
        assert_eq!(path.spawn_path, "F:/Code/My Repo");
    }
}

fn node_filesystem_path(node: &AgentNode) -> ResolvedPath {
    if worktree_segment(node).is_some() {
        if let Some(stored) = node
            .worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return resolve_raw_path(stored);
        }
        return resolve_agent_path(&node.path, worktree_segment(node));
    }
    resolve_agent_path(&node.path, None)
}

/// The node's Worktree Node dir — `Some` only for a Worktree Node, `None` for a
/// Root Node. The `None` is load-bearing: close-safety and worktree removal skip
/// Root Nodes through it (a Root Node has no worktree to inspect or delete).
pub fn node_worktree_path(node: &AgentNode) -> Option<ResolvedPath> {
    worktree_segment(node).map(|_| {
        let mut resolved = node_filesystem_path(node);
        apply_harness_runtime(&mut resolved, node.env);
        resolved
    })
}

/// Repository/query/watcher identity, distinct from the scoped launch cwd.
pub fn node_git_path(node: &AgentNode) -> ResolvedPath {
    node_worktree_path(node).unwrap_or_else(|| node_working_path(node))
}

pub fn validate_project_scope(scope: &str) -> Result<(), String> {
    if scope.is_empty() {
        return Ok(());
    }
    if scope.contains(['\\', ':'])
        || scope
            .split('/')
            .any(|s| s.is_empty() || s == "." || s == "..")
    {
        return Err(format!("Invalid relative project folder: {scope}"));
    }
    Ok(())
}

pub fn canonical_host_path_string(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    let value = value
        .strip_prefix("\\\\?\\UNC\\")
        .map(|s| format!("\\\\{s}"))
        .unwrap_or_else(|| value.strip_prefix("\\\\?\\").unwrap_or(&value).to_string());
    value.replace('\\', "/")
}

/// Exact Windows spellings of one WSL path. Keep the distribution and guest
/// path case intact; only the two Windows share names are interchangeable.
pub(crate) fn wsl_host_path_aliases(path: &Path) -> Vec<String> {
    let path = canonical_host_path_string(path);
    let path = path.trim_end_matches('/');
    let rest = if path
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("//wsl$/"))
    {
        &path[7..]
    } else if path
        .get(..16)
        .is_some_and(|p| p.eq_ignore_ascii_case("//wsl.localhost/"))
    {
        &path[16..]
    } else {
        return Vec::new();
    };
    if rest.is_empty() || rest.starts_with('/') {
        return Vec::new();
    }
    vec![format!("//wsl$/{rest}"), format!("//wsl.localhost/{rest}")]
}

/// The paths a node "owns" — its mesh root plus the resolved Worktree Node
/// dir, if any. Single canonical reader of the `use_worktree` +
/// `worktree_name` rule via `node_worktree_path`; the worktree-manager
/// (`get_git_prune_info`, issue #607) and mesh-health
/// (`find_base_branch_holder`, issue #621) both consume this so they
/// can't drift apart on the worktree-dir entry.
pub fn active_node_paths(nodes: &[AgentNode]) -> Vec<String> {
    let mut paths = Vec::new();
    for node in nodes {
        paths.push(node.path.clone());
        if let Some(resolved) = node_worktree_path(node) {
            paths.push(resolved.host_path);
        }
    }
    paths
}

/// The branches a node currently has checked out — the `branch` field of
/// every non-archived node. Sibling reader to [`active_node_paths`]: just
/// as a worktree is "active" when a node's path resolves to it, a branch
/// is "active" when a live node has it checked out.
///
/// Used by the Worktree Manager tab to (a) flag local branches with an
/// `is_active` badge in the prune list and (b) gate the delete checkbox
/// so the user can't accidentally drop a branch a live agent is using.
/// The corresponding backend guard in `commands::prune::delete_branches`
/// is defence-in-depth — a stale UI (or a direct API call) must not be
/// able to delete a branch a live node is on.
///
/// **Two filter axes the caller must handle**:
/// 1. **Mesh scope** — branch names are not filesystem-unique like paths,
///    so a `feature-a` in `/repo1` would collide with a `feature-a` in
///    `/repo2`. Callers that care about repo-scoped active-ness should
///    pre-filter `nodes` by mesh (`db::list_agent_nodes_by_mesh`) before
///    calling this. Both `delete_branches` and `get_git_prune_info`
///    mesh-scope via `db::list_agent_nodes_by_mesh(mesh_id)` — the
///    path asymmetry that previously existed (`get_git_prune_info` used
///    the global `db::list_agent_nodes`) was closed in PR #660, and
///    worktree path active-checks are now also mesh-scoped (defensive
///    symmetry even though filesystem paths are host-unique on disk).
/// 2. **Archived status** — enforced here. The function drops any node
///    whose `status == SessionStatus::Archived` so a closed agent node
///    doesn't keep its branch locked. This matches the contract
///    `db::list_agent_nodes()` provides on its own (`WHERE status !=
///    'archived'`); `db::list_agent_nodes_by_mesh` does NOT filter
///    archived, which is why the filter lives here.
pub fn active_node_branches(nodes: &[AgentNode]) -> Vec<String> {
    nodes
        .iter()
        .filter(|n| n.status != SessionStatus::Archived)
        .map(|n| n.branch.clone())
        .collect()
}

#[cfg(test)]
#[path = "host_path_cache_tests.rs"]
mod host_path_cache_tests;

#[cfg(test)]
mod tests {
    use super::*;

    /// Muse's headless `exec` records its workspace root in the Win32 verbatim
    /// form (`\\?\C:\dir`) while Buildmesh spawns the plain form; both name the
    /// same directory. Without tolerating the prefix, `muse_sessions`' workspace
    /// lookup — and every other adapter's session discovery that shares this
    /// matcher — silently loses such a node. (issue #1709 live smoke)
    #[test]
    fn directories_match_tolerates_windows_verbatim_prefix() {
        assert!(directories_match(
            r"\\?\C:\Users\me\repo",
            r"C:\Users\me\repo"
        ));
        assert!(directories_match(
            r"C:\Users\me\repo",
            r"\\?\c:\users\ME\repo"
        ));
        assert!(directories_match(
            r"\\?\UNC\srv\share\repo",
            r"\\srv\share\repo"
        ));
        // Plain and POSIX forms are unaffected.
        assert!(directories_match("/home/me/repo/", "/home/me/repo"));
        // A different directory must still not match.
        assert!(!directories_match(
            r"\\?\C:\Users\me\other",
            r"C:\Users\me\repo"
        ));
    }

    #[test]
    fn commandcode_projects_dir_resolves_base_without_slug() {
        // The base carries no slug; slug formatting lives in transcript_reader
        // (issue #1500 review). The composer test lives there too.
        let dir = commandcode_projects_dir(
            EnvType::Windows,
            r"F:\src\buildmesh\.claude\worktrees\saucy-thunderous-cove",
        )
        .expect("windows projects dir should resolve");
        let dir_str = dir.to_string_lossy().replace('\\', "/");
        assert!(
            dir_str.ends_with(".commandcode/projects"),
            "projects base should end with .commandcode/projects, got {dir_str}"
        );
        assert!(
            !dir_str.contains("saucy"),
            "base must not contain a slug, got {dir_str}"
        );
    }

    #[test]
    fn normalize_unc_to_wsl_maps_host_unc_into_spawn_form() {
        // Issue #1500 review: discovery may hold a Windows host UNC path for a
        // WSL mesh; the CLI slugged the in-WSL cwd, so normalize first.
        assert_eq!(
            normalize_unc_to_wsl(r"\\wsl$\Ubuntu\home\user\repo"),
            "/home/user/repo"
        );
        assert_eq!(
            normalize_unc_to_wsl("//wsl$/Ubuntu/home/user/repo"),
            "/home/user/repo"
        );
        assert_eq!(
            normalize_unc_to_wsl(r"\\WSL$\ubuntu\HOME\user\repo\"),
            "/HOME/user/repo"
        );
        assert_eq!(normalize_unc_to_wsl(r"\\wsl$\Ubuntu"), "/");
        // Non-UNC paths pass through borrowed (no allocation).
        assert!(matches!(
            normalize_unc_to_wsl("/home/user/repo"),
            std::borrow::Cow::Borrowed(_)
        ));
        assert!(matches!(
            normalize_unc_to_wsl(r"F:\src\buildmesh"),
            std::borrow::Cow::Borrowed(_)
        ));
        assert_eq!(normalize_unc_to_wsl(""), "");
    }

    /// Issue #1227: Windows 11's canonical per-distro UNC is
    /// `\\wsl.localhost\<Distro>\...`, distinct from the legacy `\\wsl$\...`
    /// form. Discovery / manual mesh paths can arrive in either shape and the
    /// spawn form (what the WSL agent sees as its CWD) must not embed the
    /// `\\wsl.localhost\` prefix — the in-WSL shell can't read it. Normalize
    /// both forms to POSIX `/...` so the slug / lookup / spawn layers see a
    /// single canonical input. Case-insensitive on the `wsl.localhost` token
    /// matches the existing `wsl$` handling.
    #[test]
    fn normalize_unc_to_wsl_recognises_wsl_localhost_form() {
        assert_eq!(
            normalize_unc_to_wsl(r"\\wsl.localhost\Debian\home\user\repo"),
            "/home/user/repo"
        );
        assert_eq!(
            normalize_unc_to_wsl("//wsl.localhost/Debian/home/user/repo"),
            "/home/user/repo"
        );
        assert_eq!(
            normalize_unc_to_wsl(r"\\WSL.LOCALHOST\debian\HOME\user\repo\"),
            "/HOME/user/repo"
        );
        assert_eq!(normalize_unc_to_wsl(r"\\wsl.localhost\Debian"), "/");
        // Bare `\\wsl.localhost` (no distro separator) is malformed and must
        // pass through borrowed, not panic on `find(['\\', '/'])`.
        assert!(matches!(
            normalize_unc_to_wsl(r"\\wsl.localhost"),
            std::borrow::Cow::Borrowed(_)
        ));
        // Sibling UNC roots (`\\wsl-runner\...`, `\\localhost\...`) must NOT
        // match — they share the leading `\\wsl` prefix but are not WSL
        // distro paths. Pin the boundary so a future relaxation doesn't
        // accidentally hoist them into the spawn-form rewrite.
        assert!(matches!(
            normalize_unc_to_wsl(r"\\wsl-runner\distro\home\user\repo"),
            std::borrow::Cow::Borrowed(_)
        ));
    }

    // ── wsl.localhost UNC detection (issue #1227) ─────────────────────────
    //
    // Windows 11's canonical per-distro UNC is `\\wsl.localhost\<Distro>\...`
    // (RFC 1738 hostname `wsl.localhost`); the legacy `\\wsl$\...` form is the
    // older server-name fallback. Both are valid WSL host paths, and a mesh
    // can arrive in either shape depending on how it was captured. These
    // tests pin the WSL classification for both forms on a Windows host —
    // on macOS / native Linux `env_for_path` is a hard `Environment::Windows`
    // return (see the early-return in the function body), so the assertions
    // are gated to `target_os = "windows"`.

    /// Issue #1227 (part 1): `\\wsl.localhost\Debian\...` must classify as
    /// WSL — without this, `EnvType::from(env_for_path(...))` collapses to
    /// Windows and downstream consumers (transcript reader, agent node
    /// discovery, validate_worktree_directory) silently misroute a non-default
    /// distro to the Windows code path.
    #[cfg(target_os = "windows")]
    #[test]
    fn env_for_path_classifies_wsl_localhost_as_wsl() {
        assert_eq!(
            env_for_path(Path::new(r"\\wsl.localhost\Debian\home\u\repo")),
            super::Environment::Wsl
        );
        // Forward-slash variant must match too — Windows path APIs and POSIX
        // tool outputs disagree on the separator.
        assert_eq!(
            env_for_path(Path::new("//wsl.localhost/Debian/home/u/repo")),
            super::Environment::Wsl
        );
        // Case-insensitive on the `wsl.localhost` token (parity with the
        // existing `wsl$` rule, which is also lowercased before compare).
        assert_eq!(
            env_for_path(Path::new(r"\\WSL.LOCALHOST\debian\home\u\repo")),
            super::Environment::Wsl
        );
    }

    /// Pin the boundary so `\\wsl-runner\...` (a UNC root that happens to
    /// share the `\\wsl` prefix) is NOT classified as WSL — only the exact
    /// `\\wsl$\` and `\\wsl.localhost\` tokens qualify.
    #[cfg(target_os = "windows")]
    #[test]
    fn env_for_path_does_not_misclassify_wsl_prefix_only_un_roots() {
        assert_eq!(
            env_for_path(Path::new(r"\\wsl-runner\distro\home\u\repo")),
            super::Environment::Windows
        );
        assert_eq!(
            env_for_path(Path::new(r"\\wslsomethingelse\distro\home\u")),
            super::Environment::Windows
        );
    }

    /// Issue #1227 (round-trip): when `raw_path` is already a Windows host
    /// UNC in the `.localhost` form, `to_spawn_path` must hand the WSL agent
    /// a POSIX path it can `cd` into — `\\wsl.localhost\Debian\home\u\repo`
    /// is a valid Windows UNC but is meaningless inside the WSL shell.
    #[cfg(target_os = "windows")]
    #[test]
    fn to_spawn_path_normalises_wsl_localhost_unc_for_spawned_process() {
        let spawn = to_spawn_path(Path::new(r"\\wsl.localhost\Debian\home\u\repo"));
        assert_eq!(spawn, PathBuf::from("/home/u/repo"));
        // Legacy `wsl$` form must keep working (no regression on the path
        // every existing fixture uses).
        assert_eq!(
            to_spawn_path(Path::new(r"\\wsl$\Ubuntu\home\u\repo")),
            PathBuf::from("/home/u/repo")
        );
    }

    /// `is_absolute_worktree_path` already accepts any UNC (`\\` prefix). Pin
    /// that `\\wsl.localhost\...` is treated as absolute so a user entering
    /// the canonical Windows 11 form as a Mesh `worktree_directory` doesn't
    /// fall through to the relative-join path and produce
    /// `<mesh>/\\wsl.localhost\...`.
    #[test]
    fn is_absolute_worktree_path_accepts_wsl_localhost_form() {
        assert!(is_absolute_worktree_path(
            r"\\wsl.localhost\Debian\home\u\wt"
        ));
        assert!(is_absolute_worktree_path(
            "//wsl.localhost/Debian/home/u/wt"
        ));
    }

    /// Issue #1227 (round-trip, host side): `to_host_path` must pass a
    /// Windows host UNC through unchanged. Both `\\wsl$\<distro>\...` and
    /// `\\wsl.localhost\<distro>\...` are already host paths and the distro
    /// is embedded — rewriting to `\\wsl$\\<default_distro>\...` (the
    /// `/home/...` arm's behaviour) would silently misroute a non-default
    /// distro. The doc-comment claim "the `\\`-prefixed input is returned
    /// unchanged" is load-bearing; pin it. Gated to Windows because on
    /// macOS / Linux `to_host_path` is a hard identity return (the function
    /// short-circuits before the UNC `else` branch).
    #[cfg(target_os = "windows")]
    #[test]
    fn to_host_path_passes_wsl_localhost_unc_through_unchanged() {
        let raw = r"\\wsl.localhost\Debian\home\u\repo";
        assert_eq!(to_host_path(raw), raw);
        // Empty-tail case (root only, no trailing path) — same branch, just
        // past the start of the distro name.
        assert_eq!(
            to_host_path(r"\\wsl.localhost\Debian"),
            r"\\wsl.localhost\Debian"
        );
        // Legacy form must keep passing through too — no regression on the
        // path every existing fixture uses.
        assert_eq!(
            to_host_path(r"\\wsl$\Ubuntu\home\u\repo"),
            r"\\wsl$\Ubuntu\home\u\repo"
        );
    }

    // ── Windows ↔ WSL drive conversion (issue #1226) ─────────────────────────
    //
    // The old `to_spawn_path` only knew `C:` and lowercased EVERYTHING, so a
    // mesh on any other drive silently fell through unchanged, and a
    // case-sensitive DrvFs mount got every directory name munged. The old
    // `to_host_path` panicked on the bare string `/mnt/` (no drive letter).
    // These tests pin the consolidated behavior so a regression on either
    // axis fails fast.

    /// Generic-drive detection — `D:\Code\MyRepo` must become
    /// `/mnt/d/Code/MyRepo`, not silently fall through (issue #1226 step 1).
    #[test]
    fn windows_to_wsl_converts_any_drive_letter() {
        // Each drive letter A..Z round-trips on a distinct body so a
        // copy-paste in the test can't hide a drive-stripping bug.
        for (drive_letter, drive_path) in [
            ('D', r"D:\Code\MyRepo"),
            ('E', r"E:\proj"),
            ('F', r"F:\src\repo"),
            ('Z', r"Z:\very\deep\nested\dir"),
        ] {
            // `after` in `windows_to_wsl` starts at byte `colon_pos + 1`,
            // so slice from index 2 to keep the leading separator.
            let expected = format!(
                "/mnt/{}{}",
                drive_letter.to_ascii_lowercase(),
                &drive_path[2..].replace('\\', "/")
            );
            assert_eq!(windows_to_wsl(drive_path), expected);
        }
        // Forward slashes are accepted too (`D:/Code/MyRepo` — what some
        // tools serialize). The output must still be POSIX.
        assert_eq!(windows_to_wsl("D:/Code/MyRepo"), "/mnt/d/Code/MyRepo");
        // Mixed-case drive letter is lowercased; the body is verbatim.
        assert_eq!(windows_to_wsl("d:\\Code\\MyRepo"), "/mnt/d/Code/MyRepo");
    }

    /// Case preservation — only the drive letter is case-folded; directory
    /// names are byte-for-byte from the input. A case-sensitive DrvFs mount
    /// (the `drvfs` case option in `wsl.conf`) would otherwise silently
    /// miss `/mnt/c/Code/MyRepo` because the old code munged every name.
    #[test]
    fn windows_to_wsl_preserves_body_case() {
        assert_eq!(
            windows_to_wsl(r"C:\Users\Adam\Proj"),
            "/mnt/c/Users/Adam/Proj"
        );
        assert_eq!(
            windows_to_wsl(r"C:\CODE\lowercase"),
            "/mnt/c/CODE/lowercase"
        );
        // Lowercase body stays lowercase.
        assert_eq!(windows_to_wsl(r"c:\code\lower"), "/mnt/c/code/lower");
    }

    /// Git-Bash drive style — what an MSYS git writes into worktree link
    /// files (the 2026-07-17 corruption incident). Both bare drive and
    /// drive-with-path shapes must convert; real WSL paths (`/mnt/...`,
    /// `/home/...`) must pass through.
    #[test]
    fn windows_to_wsl_converts_git_bash_drive_style() {
        assert_eq!(windows_to_wsl("/f/src/repo"), "/mnt/f/src/repo");
        assert_eq!(
            windows_to_wsl("/f/src/repo/.git/worktrees/wt"),
            "/mnt/f/src/repo/.git/worktrees/wt"
        );
        assert_eq!(windows_to_wsl("/f"), "/mnt/f");
        // Real WSL paths must NOT be re-mangled by the drive-style arm.
        assert_eq!(windows_to_wsl("/mnt/f/src"), "/mnt/f/src");
        assert_eq!(windows_to_wsl("/home/u/repo"), "/home/u/repo");
        // Normal Unix paths must NOT be re-mangled (first segment is
        // multi-char — `/usr/...`, `/var/...`).
        assert_eq!(windows_to_wsl("/usr/bin/bash"), "/usr/bin/bash");
    }

    /// Non-Windows inputs pass through unchanged — POSIX paths stay POSIX,
    /// UNC stays UNC (WSL can't open `\\server\share` UNC form, so
    /// silently rewriting it into `//server/share` would produce an
    /// unopenable path; the consolidated function refuses).
    #[test]
    fn windows_to_wsl_passes_through_posix_and_unc() {
        assert_eq!(windows_to_wsl("/home/user/repo"), "/home/user/repo");
        assert_eq!(windows_to_wsl("/mnt/c/Users/Adam"), "/mnt/c/Users/Adam");
        assert_eq!(windows_to_wsl("/usr/bin/bash"), "/usr/bin/bash");
        // UNC strings are NOT silently rewritten (issue #1226 finding #3).
        assert_eq!(
            windows_to_wsl(r"\\server\share\repo"),
            r"\\server\share\repo"
        );
        // Relative paths pass through.
        assert_eq!(windows_to_wsl("relative/path"), "relative/path");
        // Empty string passes through.
        assert_eq!(windows_to_wsl(""), "");
    }

    /// Malformed inputs (not a clean drive, contains `:` but with extra
    /// junk) must pass through rather than being silently mangled.
    #[test]
    fn windows_to_wsl_rejects_malformed_drive_prefix() {
        // Empty drive (leading colon) — no drive byte, fails the alphabetic
        // check and falls through unchanged.
        assert_eq!(windows_to_wsl(":foo"), ":foo");
        // Drive + path that doesn't start with a separator — keep input.
        assert_eq!(windows_to_wsl("C:foo"), "C:foo");
        // Multi-char drive — keep input (Windows doesn't have multi-char
        // drive letters, so this is never a real drive path).
        assert_eq!(windows_to_wsl("AB:\\foo"), "AB:\\foo");
        // Numeric prefix — keep input.
        assert_eq!(windows_to_wsl("1:/foo"), "1:/foo");
    }

    /// `to_host_path`'s `/mnt/` branch used to panic on the bare prefix
    /// `/mnt/` (no drive letter) because `path[6..]` is byte-index 6 on a
    /// string of length 5. A typo'd mesh path would crash whatever thread
    /// resolved it. The guard now returns the input unchanged (issue
    /// #1226 finding #2).
    #[test]
    fn to_host_path_does_not_panic_on_bare_mnt_prefix() {
        assert_eq!(to_host_path("/mnt/"), "/mnt/");
        // And malformed shapes that are NOT a Windows mount.
        assert_eq!(to_host_path("/mnt/foo"), "/mnt/foo");
        assert_eq!(to_host_path("/mnt/123"), "/mnt/123");
        assert_eq!(to_host_path("/mnt/cfoo"), "/mnt/cfoo");
    }

    /// The happy paths for `to_host_path`'s `/mnt/` arm — drive letter
    /// uppercased, slashes flipped, drive-only handled as `C:`. Pinned so
    /// the guards above don't accidentally swallow these.
    #[test]
    #[cfg(windows)]
    fn to_host_path_converts_mnt_to_windows_drive() {
        assert_eq!(to_host_path("/mnt/c/Users"), "C:\\Users");
        assert_eq!(to_host_path("/mnt/d/Code/MyRepo"), "D:\\Code\\MyRepo");
        assert_eq!(to_host_path("/mnt/c"), "C:");
        // Lowercase drive is uppercased; case in the body is preserved.
        assert_eq!(
            to_host_path("/mnt/c/Users/Adam/Proj"),
            "C:\\Users\\Adam\\Proj"
        );
    }

    /// The WSL/native split for a mesh path, on the only host where the
    /// distinction exists at all. These are the literal shapes Build/Run
    /// receives from a WSL mesh; the classification decides whether the
    /// shell gets a POSIX cwd or a translated Windows one.
    #[cfg(target_os = "windows")]
    #[test]
    fn env_for_path_classifies_wsl_mesh_paths_on_a_windows_host() {
        for path in [
            "/mnt/d/projects/myapp",
            "/home/user/projects/myapp",
            r"\\wsl$\Ubuntu\home\user\mesh",
            r"\\wsl.localhost\Debian\home\user\mesh",
        ] {
            assert_eq!(
                env_for_path(Path::new(path)),
                super::Environment::Wsl,
                "{path} should classify as WSL"
            );
        }
        // Drive-letter paths, in either separator style, are Windows-native.
        for path in [r"C:\Projects\myapp", "X:/src/buildmesh", "F:/Code/MyRepo"] {
            assert_eq!(
                env_for_path(Path::new(path)),
                super::Environment::Windows,
                "{path} should classify as Windows"
            );
        }
    }

    /// `/home/…` and `/root/…` become `\\wsl$\<distro>\…`, and the distro is
    /// the *supplied* one. Hard-coding `Ubuntu` here — or letting a test call
    /// the live `wsl.exe` probe — would pass on a developer machine running a
    /// single distribution while a Debian mesh resolved to a directory that
    /// does not exist, and the failure would only surface at spawn time.
    #[cfg(target_os = "windows")]
    #[test]
    fn to_host_path_home_paths_use_the_supplied_distribution() {
        assert_eq!(
            to_host_path_with_distro("/home/alond/mesh", || Some("Debian".to_string())),
            r"\\wsl$\Debian\home\alond\mesh"
        );
        assert_eq!(
            to_host_path_with_distro("/root/project", || Some("openSUSE".to_string())),
            r"\\wsl$\openSUSE\root\project"
        );
        // Nothing detected (probe returns `None`): the documented `Ubuntu`
        // fallback, not an empty or malformed UNC.
        assert_eq!(
            to_host_path_with_distro("/home/alond/mesh", || None),
            r"\\wsl$\Ubuntu\home\alond\mesh"
        );
    }

    /// A path that is already a Windows host path needs no translation, so
    /// `to_host_path` returns it unchanged. Both separator styles occur in
    /// practice — `C:\…` from the Windows API, `X:/…` from user input and
    /// from mesh rows persisted verbatim.
    #[cfg(target_os = "windows")]
    #[test]
    fn to_host_path_leaves_windows_host_paths_unchanged() {
        for path in [r"C:\Projects\myapp", "X:/src/buildmesh"] {
            assert_eq!(
                to_host_path_with_distro(path, || Some("Debian".to_string())),
                path,
                "{path} should pass through unchanged"
            );
        }
    }

    /// WSL does not exist on macOS or native Linux, so a `/home/…` or
    /// `/mnt/…` path there is *already* host-native and must not be rewritten
    /// into a `\\wsl$\…` UNC that no git2/file op on that host can open.
    /// Asserting both arms inside one test keeps the non-Windows branch under
    /// test on Linux CI instead of `#[cfg]`-ing the whole case away.
    #[test]
    fn native_hosts_treat_posix_paths_as_host_native() {
        if cfg!(target_os = "windows") {
            assert_eq!(
                env_for_path(Path::new("/home/alond/mesh")),
                super::Environment::Wsl
            );
            assert!(
                to_host_path("/home/alond/mesh").starts_with(r"\\wsl$\"),
                "a Windows host must translate the WSL home path into a UNC"
            );
        } else {
            for path in ["/home/alond/mesh", "/mnt/d/projects/myapp"] {
                assert_eq!(
                    env_for_path(Path::new(path)),
                    super::Environment::Windows,
                    "{path} is host-native off Windows"
                );
                assert_eq!(
                    to_host_path(path),
                    path,
                    "{path} must not be translated off Windows"
                );
            }
        }
    }

    #[test]
    fn runtime_host_path_converts_relocated_wsl_home() {
        let converted = to_host_path_for_runtime("/var/lib/codex", EnvType::Wsl);
        if cfg!(target_os = "windows") {
            assert!(converted.starts_with("\\\\wsl$\\"));
            assert!(converted.ends_with("\\var\\lib\\codex"));
        } else {
            assert_eq!(converted, "/var/lib/codex");
        }
    }

    /// `to_spawn_path`'s WSL arm is a one-line delegate to `windows_to_wsl`
    /// — the seven `windows_to_wsl_*` tests above cover the conversion
    /// logic. `to_spawn_path` itself is environment-gated (`current_env()`
    /// is hard-coded to `Windows` on non-WSL hosts including Linux CI), so
    /// a runtime test that branches on `current_env()` either runs only on
    /// a real WSL host (out of CI reach) or short-circuits silently. The
    /// dispatcher's structural correctness is covered by `cargo clippy`'s
    /// dead-code / unreachable-arm warnings if the delegate ever goes
    /// missing.

    // ── Configurable Worktree Node directories (issue #1519) ────────────────

    #[test]
    fn effective_dir_never_doubles_separators_on_trailing_slash_root() {
        // A stored root with a trailing separator (e.g. from a CLI import)
        // must join to exactly one separator on both sides of the contract
        // (see `getEffectiveWorktreeDir`).
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh/", None, None),
            "/repo/mesh/.worktrees"
        );
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh/", None, Some("custom-wt")),
            "/repo/mesh/custom-wt"
        );
    }

    #[test]
    fn effective_dir_defaults_to_worktrees_when_unconfigured() {
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", None, None),
            "/repo/mesh/.worktrees"
        );
        // Blank collapses to inherit/default.
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("   "), Some("")),
            "/repo/mesh/.worktrees"
        );
    }

    #[test]
    fn effective_dir_relative_app_setting_applies_to_inheriting_meshes() {
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", None, Some("custom-wt")),
            "/repo/mesh/custom-wt"
        );
        // Trimmed; trailing separators collapsed so `<dir>/<name>` never doubles.
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", None, Some("  custom-wt/ ")),
            "/repo/mesh/custom-wt"
        );
    }

    #[test]
    fn effective_dir_mesh_override_wins_over_app_default() {
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("mesh-wt"), Some("app-wt")),
            "/repo/mesh/mesh-wt"
        );
        // Clearing the override restores inheritance.
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("  "), Some("app-wt")),
            "/repo/mesh/app-wt"
        );
    }

    #[test]
    fn effective_dir_absolute_used_verbatim() {
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("/tmp/wt"), None),
            "/tmp/wt"
        );
        // No shell/`~` expansion — treated literally (relative → joins).
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("~/wt"), None),
            "/repo/mesh/~/wt"
        );
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("$HOME/wt"), None),
            "/repo/mesh/$HOME/wt"
        );
    }

    #[test]
    fn is_absolute_detects_posix_windows_and_unc() {
        assert!(is_absolute_worktree_path("/tmp/wt"));
        assert!(is_absolute_worktree_path("C:\\wt"));
        assert!(is_absolute_worktree_path("C:/wt"));
        assert!(is_absolute_worktree_path("\\\\wsl$\\Ubuntu\\home\\u"));
        assert!(!is_absolute_worktree_path("custom-wt"));
        assert!(!is_absolute_worktree_path("a/b"));
        assert!(!is_absolute_worktree_path("~/wt"));
        assert!(!is_absolute_worktree_path("$HOME/wt"));
        assert!(!is_absolute_worktree_path(""));
        assert!(!is_absolute_worktree_path("C:"));
    }

    #[test]
    fn resolve_node_raw_joins_effective_dir_and_trimmed_name() {
        assert_eq!(
            resolve_worktree_node_raw("/repo/mesh/custom", "  my-node  "),
            "/repo/mesh/custom/my-node"
        );
    }

    #[test]
    fn resolve_in_dir_uses_new_default_while_legacy_resolution_stays_put() {
        let legacy = resolve_agent_path("/repo/mesh", Some("my-node"));
        let effective = effective_worktree_dir_raw("/repo/mesh", None, None);
        let via_dir = resolve_agent_path_in_dir("/repo/mesh", &effective, Some("my-node"));
        assert_eq!(legacy.raw_path, "/repo/mesh/.claude/worktrees/my-node");
        assert_eq!(via_dir.raw_path, "/repo/mesh/.worktrees/my-node");
    }

    #[test]
    fn node_working_path_prefers_persisted_worktree_path() {
        let mut node = AgentNode {
            path: "/repo/mesh".to_string(),
            worktree_name: Some("my-node".to_string()),
            use_worktree: true,
            worktree_path: Some("/repo/mesh/custom/my-node".to_string()),
            ..Default::default()
        };
        assert_eq!(
            node_working_path(&node).raw_path,
            "/repo/mesh/custom/my-node"
        );
        // Blank stored path falls back to legacy (hand-edited blank).
        node.worktree_path = Some("   ".to_string());
        assert_eq!(
            node_working_path(&node).raw_path,
            "/repo/mesh/.claude/worktrees/my-node"
        );
        // Legacy rows without stored path retain the legacy fallback.
        node.worktree_path = None;
        assert_eq!(
            node_working_path(&node).raw_path,
            "/repo/mesh/.claude/worktrees/my-node"
        );
        // Root nodes ignore a stale stored path.
        node.use_worktree = false;
        node.worktree_path = Some("/repo/mesh/custom/my-node".to_string());
        assert_eq!(node_working_path(&node).raw_path, "/repo/mesh");
    }

    #[test]
    fn manual_warm_claim_resolves_through_normalized_node_path() {
        // Issue #1519 review: warm-pool rows store HOST paths (UNC on WSL)
        // while `worktree_path` stores RAW form. The spawn must resolve the
        // node's normalized raw path — feeding the host UNC form into
        // `resolve_raw_path` yields a UNC `spawn_path` that `wsl.exe --cd`
        // rejects on Windows. This pins the storage contract both halves
        // rely on (`prepare_context` normalizes at claim time).
        let raw = normalize_unc_to_wsl("\\\\wsl$\\Ubuntu\\home\\u\\wt\\slug").into_owned();
        assert_eq!(raw, "/home/u/wt/slug");
        let node = AgentNode {
            path: "/home/u/repo".to_string(),
            worktree_name: Some("slug".to_string()),
            use_worktree: true,
            worktree_path: Some(raw.clone()),
            ..Default::default()
        };
        let resolved = node_working_path(&node);
        assert_eq!(resolved.raw_path, raw);
        assert!(
            !resolved.raw_path.starts_with("\\\\"),
            "raw_path must never be UNC — downstream derivation assumes raw form, got: {}",
            resolved.raw_path
        );
    }

    #[test]
    fn normalize_worktree_directory_trims_and_collapses_blank() {
        assert_eq!(normalize_worktree_directory(None), None);
        assert_eq!(normalize_worktree_directory(Some("   ")), None);
        assert_eq!(
            normalize_worktree_directory(Some("  custom  ")),
            Some("custom".to_string())
        );
    }

    #[test]
    fn validate_relative_and_blank_collapse() {
        assert_eq!(
            validate_worktree_directory("/repo/mesh", None).unwrap(),
            None
        );
        assert_eq!(
            validate_worktree_directory("/repo/mesh", Some("   ")).unwrap(),
            None
        );
        assert_eq!(
            validate_worktree_directory("/repo/mesh", Some("  custom  ")).unwrap(),
            Some("custom".to_string())
        );
        // Absolute in the same env as the mesh passes (on non-Windows every
        // path is native so this always passes; on Windows the mesh/path
        // pair below shares the native env).
        assert!(validate_worktree_directory("/tmp/mesh", Some("/tmp/wt"))
            .unwrap()
            .is_some());
    }

    #[test]
    fn validate_rejects_directory_traversal_and_dot_segments() {
        for bad in [
            "..",
            ".",
            "../..",
            "../../etc",
            "sub/../../etc",
            "wt/../..",
            "./wt",
            "wt/.",
        ] {
            let err = validate_worktree_directory("/repo/mesh", Some(bad))
                .expect_err(&format!("{bad:?} must be rejected"));
            assert!(
                err.contains("must stay inside the mesh") || err.contains("resolves to nothing"),
                "traversal input {bad:?} needs an actionable error, got: {err}"
            );
        }
        // Near-misses that are legitimate names stay valid.
        assert_eq!(
            validate_worktree_directory("/repo/mesh", Some("..wt")).unwrap(),
            Some("..wt".to_string())
        );
        assert_eq!(
            validate_worktree_directory("/repo/mesh", Some("my..wt")).unwrap(),
            Some("my..wt".to_string())
        );
    }

    #[test]
    fn validate_rejects_drive_relative_and_forbidden_characters() {
        let err = validate_worktree_directory("/repo/mesh", Some("\\foo\\bar"))
            .expect_err("single-leading-backslash must be rejected");
        assert!(err.contains("drive-relative"), "got: {err}");
        for bad in ["a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b", "C:foo"] {
            validate_worktree_directory("/repo/mesh", Some(bad))
                .expect_err(&format!("{bad:?} must be rejected"));
        }
        // Consecutive separators are rejected rather than silently collapsed.
        validate_worktree_directory("/repo/mesh", Some("a//b"))
            .expect_err("empty segment must be rejected");
    }

    #[test]
    fn validate_normalizes_relative_and_absolute_forms() {
        // Leading/trailing separators stripped on relative values.
        assert_eq!(
            validate_worktree_directory("/repo/mesh", Some("  custom-wt/ ")).unwrap(),
            Some("custom-wt".to_string())
        );
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("custom-wt/"), None),
            "/repo/mesh/custom-wt"
        );
        // Trailing separators trimmed on absolute values for consistency.
        assert_eq!(
            effective_worktree_dir_raw("/repo/mesh", Some("/tmp/wt/"), None),
            "/tmp/wt"
        );
        // Filesystem roots are rejected, not joined.
        for root in ["/", "///", "C:", "C:\\", "C:/"] {
            validate_worktree_directory("C:\\repo\\mesh", Some(root))
                .expect_err(&format!("{root:?} must be rejected"));
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn validate_absolute_mismatch_errors_with_actionable_message() {
        let err = validate_worktree_directory(r"C:\repo\mesh", Some("/home/user/wt"))
            .expect_err("WSL absolute for a Windows mesh must be rejected");
        assert!(
            err.contains("same environment"),
            "mismatch error must be actionable, got: {err}"
        );
        let err = validate_worktree_directory("/home/user/mesh", Some(r"C:\wt"))
            .expect_err("Windows absolute for a WSL mesh must be rejected");
        assert!(
            err.contains("same environment"),
            "mismatch error must be actionable, got: {err}"
        );
    }
}
