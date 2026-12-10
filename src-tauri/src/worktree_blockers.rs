//! Which processes are holding a worktree directory, so a blocked cleanup can
//! be made actionable (issue #2139).
//!
//! The failure the user actually sees is an OS error — error 32 ("being used by
//! another process") for a root handle, error 5 ("access is denied") for a
//! child-directory handle — which names *no* process. Without a diagnosis the
//! only recovery is "close things until it works".
//!

mod handles;

use serde::Serialize;
use ts_rs::TS;

pub const REASON_WORKING_DIRECTORY: &str = "working-directory";
pub const REASON_EXECUTABLE: &str = "executable-inside-worktree";
pub const REASON_OPEN_HANDLE: &str = "open-handle";

pub const ACTION_END_PROCESS: &str = "end-process";
pub const ACTION_RELEASE_HANDLES: &str = "release-handles";
pub const ACTION_NONE: &str = "none";

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "BlockingProcess.ts")]
pub struct BlockingProcess {
    pub pid: u32,
    /// Best-effort process name (executable file name).
    pub name: Option<String>,
    /// Full executable path when readable.
    pub executable_path: Option<String>,
    pub reason: String,
    /// The path that matched, so the user can see exactly which folder is held.
    pub detail: String,
    pub handle_count: u32,
    pub exited: bool,
    pub recommended_action: String,
}

impl BlockingProcess {
    /// A one-line summary for a toast/diagnostics block.
    pub fn describe(&self) -> String {
        let who = self.name.as_deref().unwrap_or("unknown process");
        format!("{who} (pid {}) — {}", self.pid, self.reason)
    }
}

struct Resident {
    pid: u32,
    name: Option<String>,
    executable_path: Option<String>,
    reason: &'static str,
    detail: String,
}

/// Failing to read a process is not an error, it simply isn't reported: a
/// protected or just-exited process contributes no diagnosis rather than a
/// wrong one.
pub fn diagnose_blocking_processes(path: &str) -> Vec<BlockingProcess> {
    let roots = roots_of(path);
    if roots.is_empty() {
        return Vec::new();
    }
    let held = handles::handles_inside(&roots).unwrap_or_default();
    merge_rows(
        residents(&roots),
        &held.handles,
        current_pid(),
        &handles::process_has_exited,
        &describe_process,
    )
}

fn merge_rows(
    residents: Vec<Resident>,
    held: &[handles::HeldHandle],
    our_pid: u32,
    has_exited: &dyn Fn(u32) -> bool,
    describe: &dyn Fn(u32) -> (Option<String>, Option<String>),
) -> Vec<BlockingProcess> {
    let mut rows: Vec<BlockingProcess> = Vec::new();
    for resident in residents {
        match rows.iter_mut().find(|row| row.pid == resident.pid) {
            Some(row) => {
                if resident.reason == REASON_WORKING_DIRECTORY {
                    row.reason = resident.reason.to_string();
                    row.detail = resident.detail;
                }
            }
            None => rows.push(BlockingProcess {
                pid: resident.pid,
                name: resident.name,
                executable_path: resident.executable_path,
                reason: resident.reason.to_string(),
                detail: resident.detail,
                handle_count: 0,
                exited: false,
                recommended_action: ACTION_NONE.to_string(),
            }),
        }
    }
    for handle in held {
        match rows.iter_mut().find(|row| row.pid == handle.pid) {
            Some(row) => row.handle_count += 1,
            None => {
                let (name, executable_path) = describe(handle.pid);
                rows.push(BlockingProcess {
                    pid: handle.pid,
                    name,
                    executable_path,
                    reason: REASON_OPEN_HANDLE.to_string(),
                    detail: handle.path.clone(),
                    handle_count: 1,
                    exited: false,
                    recommended_action: ACTION_NONE.to_string(),
                });
            }
        }
    }
    for row in &mut rows {
        row.exited = has_exited(row.pid);
        row.recommended_action = if row.pid == our_pid {
            ACTION_NONE
        } else if row.exited {
            if row.handle_count > 0 {
                ACTION_RELEASE_HANDLES
            } else {
                ACTION_NONE
            }
        } else if row.reason == REASON_OPEN_HANDLE {
            ACTION_RELEASE_HANDLES
        } else {
            ACTION_END_PROCESS
        }
        .to_string();
    }
    rows
}

/// Explicitly terminate a process that the diagnosis named, re-checked here.
///
/// Never called automatically: the only caller is a user acting on one diagnosed
/// blocker. The pid is re-checked against a *fresh* diagnosis of the same
/// worktree before anything is terminated, because process IDs are reused on
/// Windows — the pid a user saw a minute ago may now belong to an unrelated
/// program, and the kill reaches its children too (issue #2139 review round 1).
pub fn release_blocker(worktree_path: &str, pid: u32) -> Result<(), String> {
    let blockers = diagnose_blocking_processes(worktree_path);
    let Some(blocker) = blockers.iter().find(|blocker| blocker.pid == pid) else {
        return Err(format!(
            "process {pid} is no longer holding {worktree_path} — refusing to end it \
             (its id may have been reused)"
        ));
    };
    if pid == current_pid() {
        return Err("Buildmesh will not end its own process".to_string());
    }
    if blocker.exited {
        return Err(format!(
            "process {pid} has already exited without releasing {worktree_path} — \
             release its handles instead"
        ));
    }
    terminate_process(pid)
}

pub fn release_handles(worktree_path: &str, pid: u32) -> Result<u32, String> {
    if pid == current_pid() {
        return Err("Buildmesh will not close its own handles".to_string());
    }
    let roots = roots_of(worktree_path);
    let scan = handles::handles_inside(&roots)
        .ok_or_else(|| "the open handles on this system could not be read".to_string())?;
    let held: Vec<&handles::HeldHandle> = scan
        .handles
        .iter()
        .filter(|handle| handle.pid == pid)
        .collect();
    if held.is_empty() {
        return Err(format!(
            "process {pid} is no longer holding {worktree_path} — nothing was released \
             (its id may have been reused)"
        ));
    }
    let mut closed = 0u32;
    let mut last_error = String::new();
    for handle in held {
        match handles::close_remote_handle(handle, &roots) {
            Ok(()) => closed += 1,
            Err(error) => last_error = error,
        }
    }
    if closed == 0 {
        Err(last_error)
    } else {
        Ok(closed)
    }
}

#[derive(Debug, Clone)]
pub struct ReleasedHolder {
    pub pid: u32,
    pub name: Option<String>,
    pub handles: u32,
}

pub fn release_exited_holders(worktree_path: &str) -> Vec<ReleasedHolder> {
    release_holders_where(worktree_path, &handles::process_has_exited)
}

pub(crate) fn release_holders_where(
    worktree_path: &str,
    eligible: &dyn Fn(u32) -> bool,
) -> Vec<ReleasedHolder> {
    let roots = roots_of(worktree_path);
    let Some(scan) = handles::handles_inside(&roots) else {
        return Vec::new();
    };
    let our_pid = current_pid();
    let mut released: Vec<ReleasedHolder> = Vec::new();
    for handle in &scan.handles {
        if handle.pid == our_pid || !eligible(handle.pid) {
            continue;
        }
        if let Err(error) = handles::close_remote_handle(handle, &roots) {
            tracing::debug!(
                "could not release {} held by exited process {}: {}",
                handle.path,
                handle.pid,
                error
            );
            continue;
        }
        match released.iter_mut().find(|holder| holder.pid == handle.pid) {
            Some(holder) => holder.handles += 1,
            None => released.push(ReleasedHolder {
                pid: handle.pid,
                name: describe_process(handle.pid).0,
                handles: 1,
            }),
        }
    }
    released
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InPlaceRemoval {
    Safe { holders: Vec<String> },
    Unsafe(String),
}

pub fn assess_in_place_removal(worktree_path: &str) -> InPlaceRemoval {
    let roots = roots_of(worktree_path);
    if roots.is_empty() {
        return InPlaceRemoval::Unsafe("the worktree path is empty".to_string());
    }
    if let Some(resident) = residents(&roots)
        .into_iter()
        .find(|resident| !handles::process_has_exited(resident.pid))
    {
        return InPlaceRemoval::Unsafe(format!(
            "{} (pid {}) is running inside the worktree",
            resident.name.as_deref().unwrap_or("a process"),
            resident.pid
        ));
    }
    let Some(scan) = handles::handles_inside(&roots) else {
        return InPlaceRemoval::Unsafe(
            "the open handles on this system could not be read".to_string(),
        );
    };
    assess_handle_scan(
        &scan,
        || {
            first_undeletable_entry(
                std::path::Path::new(worktree_path),
                &handles::can_open_for_delete,
            )
        },
        |pid| describe_process(pid).0,
    )
}

fn assess_handle_scan(
    scan: &handles::HandleScan,
    first_undeletable: impl FnOnce() -> Option<String>,
    process_name: impl Fn(u32) -> Option<String>,
) -> InPlaceRemoval {
    if scan.handles.is_empty() {
        return InPlaceRemoval::Unsafe(
            if scan.complete {
                "no visible process holds it"
            } else {
                "no visible process holds it (some handles could not be examined)"
            }
            .to_string(),
        );
    }
    let mut names: Vec<(u32, String)> = Vec::new();
    for handle in &scan.handles {
        if !names.iter().any(|(pid, _)| *pid == handle.pid) {
            let name = process_name(handle.pid).unwrap_or_else(|| "unknown process".to_string());
            names.push((handle.pid, name));
        }
    }
    if let Some(blocked) = first_undeletable() {
        let wanted = normalize(&plain_path(&blocked));
        let holder = scan
            .handles
            .iter()
            .find(|handle| wanted.is_some() && normalize(&handle.path) == wanted)
            .and_then(|handle| names.iter().find(|(pid, _)| *pid == handle.pid));
        return InPlaceRemoval::Unsafe(match holder {
            Some((pid, name)) => {
                format!("{blocked} is held without delete sharing by {name} (pid {pid})")
            }
            None => format!(
                "{blocked} is held without delete sharing by a process that could not be examined"
            ),
        });
    }
    InPlaceRemoval::Safe {
        holders: names
            .into_iter()
            .map(|(pid, name)| format!("{name} (pid {pid})"))
            .collect(),
    }
}

fn first_undeletable_entry(
    root: &std::path::Path,
    can_open_for_delete: &dyn Fn(&str) -> bool,
) -> Option<String> {
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let shown = directory.to_string_lossy().to_string();
        if !can_open_for_delete(&shown) {
            return Some(shown);
        }
        let Ok(entries) = std::fs::read_dir(&directory) else {
            return Some(shown);
        };
        for entry in entries {
            let Ok(entry) = entry else {
                return Some(shown);
            };
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                return Some(path.to_string_lossy().to_string());
            };
            if kind.is_dir() && !kind.is_symlink() {
                pending.push(path);
            } else {
                let shown = path.to_string_lossy().to_string();
                if !can_open_for_delete(&shown) {
                    return Some(shown);
                }
            }
        }
    }
    None
}

fn roots_of(path: &str) -> Vec<String> {
    let mut roots: Vec<String> = Vec::new();
    if let Some(root) = normalize(path) {
        roots.push(root);
    }
    if let Ok(canonical) = std::fs::canonicalize(path) {
        if let Some(root) = normalize(&plain_path(&canonical.to_string_lossy())) {
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
    }
    roots
}

fn plain_path(path: &str) -> String {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(local) = path.strip_prefix(r"\\?\") {
        local.to_string()
    } else {
        path.to_string()
    }
}

fn residents(roots: &[String]) -> Vec<Resident> {
    #[cfg(target_os = "windows")]
    {
        windows::residents(roots, current_pid())
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix::residents(roots, current_pid())
    }
}

fn describe_process(pid: u32) -> (Option<String>, Option<String>) {
    #[cfg(target_os = "windows")]
    {
        windows::describe_process(pid)
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix::describe_process(pid)
    }
}

fn inside_any(candidate: &str, roots: &[String]) -> bool {
    roots.iter().any(|root| is_inside(candidate, root))
}

/// Terminate a process outright. Reachable only through [`release_blocker`],
/// which exists to prove the process is still holding the worktree first — the
/// app never closes an application by itself (issue #2139).
pub fn terminate_process(pid: u32) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // `taskkill /F /T` also takes the process's children down, which is what
        // the process-tree kill on the close path uses. It is user-requested
        // here, one pid at a time, after the diagnosis named it.
        crate::process_util::kill_process_tree(pid);
        if wait_for_exit(pid, std::time::Duration::from_millis(500)) {
            Ok(())
        } else {
            Err(format!(
                "process {pid} did not exit after the termination request"
            ))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix::kill(pid);
        if wait_for_exit(pid, std::time::Duration::from_millis(500)) {
            Ok(())
        } else {
            Err(format!(
                "process {pid} did not exit after the termination request"
            ))
        }
    }
}

fn current_pid() -> u32 {
    std::process::id()
}

/// The path to test membership of, normalized the same way on both platforms:
/// trailing separators dropped and separators unified to `/`. Lowercasing is
/// Windows-only, where paths are case-insensitive; on Unix two paths that
/// differ in case are different files.
fn normalize(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return None;
    }
    let unified = trimmed.replace('\\', "/");
    Some(if cfg!(target_os = "windows") {
        unified.to_lowercase()
    } else {
        unified
    })
}

/// Whether `candidate` is `root` itself or lives inside it. Both must be
/// normalized first.
fn is_inside(candidate: &str, root: &str) -> bool {
    let Some(candidate) = normalize(candidate) else {
        return false;
    };
    candidate == root || candidate.starts_with(&format!("{root}/"))
}

/// Poll until the process is gone, or the bounded wait expires.
fn wait_for_exit(pid: u32, budget: std::time::Duration) -> bool {
    #[cfg(target_os = "windows")]
    {
        windows::wait_for_exit(pid, budget)
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix::wait_for_exit(pid, budget)
    }
}

// Windows

#[cfg(target_os = "windows")]
mod windows {
    use super::{inside_any, Resident, REASON_EXECUTABLE, REASON_WORKING_DIRECTORY};
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;

    const STATUS_SUCCESS: i32 = 0;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    /// A Win32 handle. Kept as a pointer rather than an integer so the kernel32
    /// declarations below have the same signature as the ones the crate
    /// already declares in `diagnostics`: Rust requires two `extern` blocks in
    /// one crate to agree on an imported symbol's signature, or it warns.
    type Handle = *mut std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_VM_READ: u32 = 0x0010;
    const PROCESS_BASIC_INFORMATION: u32 = 0;
    /// `ProcessWow64Information` — for a WOW64 process this is *its* 32-bit PEB
    /// address, which is what the 32-bit layout has to be read from.
    const PROCESS_WOW64_INFORMATION: u32 = 26;
    /// `PROCESS_NAME_WIN32` — the path in `C:\…` form rather than the raw
    /// `\Device\HarddiskVolumeN\…` device path.
    const PROCESS_NAME_WIN32: u32 = 0;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    /// Matches winternl's `PROCESS_BASIC_INFORMATION` field order, so the
    /// struct's own padding puts `peb_base_address` where the API writes it.
    #[repr(C)]
    struct ProcessBasicInformation {
        exit_status: i32,
        _padding: u32,
        peb_base_address: usize,
        affinity_mask: usize,
        base_priority: isize,
        unique_process_id: usize,
        inherited_from_unique_process_id: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
        fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn QueryFullProcessImageNameW(
            process: Handle,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn IsWow64Process(process: Handle, wow64: *mut i32) -> i32;
        fn GetLastError() -> u32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            process: Handle,
            information_class: u32,
            info: *mut std::ffi::c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
        fn NtReadVirtualMemory(
            process: Handle,
            base: *const std::ffi::c_void,
            buffer: *mut std::ffi::c_void,
            size: usize,
            read: *mut usize,
        ) -> i32;
    }

    pub fn residents(roots: &[String], our_pid: u32) -> Vec<Resident> {
        let mut found: Vec<Resident> = Vec::new();
        let mut entries = snapshot_processes();
        for (pid, name) in entries.drain(..) {
            if pid == our_pid || pid == 0 || pid == 4 {
                // Our own process (we can't block ourselves), and the idle and
                // system processes, which have no executable inside any repo.
                continue;
            }
            let Some(process) = open_process(pid) else {
                continue; // just exited, or protected: nothing to report
            };
            let executable = read_image_name(process);
            if let Some(exe) = &executable {
                if inside_any(exe, roots) {
                    found.push(Resident {
                        pid,
                        name: Some(name.clone()),
                        executable_path: executable.clone(),
                        reason: REASON_EXECUTABLE,
                        detail: exe.clone(),
                    });
                }
            }
            if let Some(cwd) = read_working_directory(process) {
                if inside_any(&cwd, roots) {
                    found.push(Resident {
                        pid,
                        name: Some(name),
                        executable_path: executable,
                        reason: REASON_WORKING_DIRECTORY,
                        detail: cwd,
                    });
                }
            }
            unsafe { CloseHandle(process) };
        }
        found
    }

    pub fn describe_process(pid: u32) -> (Option<String>, Option<String>) {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if invalid(handle) {
            return (None, None);
        }
        let executable = read_image_name(handle);
        unsafe { CloseHandle(handle) };
        let name = executable.as_deref().and_then(|path| {
            std::path::Path::new(path)
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
        });
        (name, executable)
    }

    fn snapshot_processes() -> Vec<(u32, String)> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if invalid(snapshot) {
            return Vec::new();
        }
        let mut entry: ProcessEntry32W = unsafe { std::mem::zeroed() };
        entry.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
        let mut list = Vec::new();
        if unsafe { Process32FirstW(snapshot, &mut entry) } != 0 {
            loop {
                list.push((entry.th32_process_id, utf16_entry(&entry.sz_exe_file)));
                if unsafe { Process32NextW(snapshot, &mut entry) } == 0 {
                    break;
                }
            }
        }
        unsafe { CloseHandle(snapshot) };
        list
    }

    /// Both `INVALID_HANDLE_VALUE` (a null-ish `-1`) and a null return mean
    /// "no handle".
    fn invalid(handle: Handle) -> bool {
        handle.is_null() || handle as isize == -1
    }

    fn open_process(pid: u32) -> Option<Handle> {
        let handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid) };
        if invalid(handle) {
            None
        } else {
            Some(handle)
        }
    }

    fn read_image_name(process: Handle) -> Option<String> {
        let mut buffer = vec![0u16; 1024];
        let mut size = buffer.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, buffer.as_mut_ptr(), &mut size)
        } == 0
        {
            return None;
        }
        buffer.truncate(size as usize);
        Some(OsString::from_wide(&buffer).to_string_lossy().to_string())
    }

    /// Read the process's current directory out of its process environment
    /// block: `PEB.ProcessParameters.CurrentDirectory.DosPath`.
    /// The layouts differ between a 64-bit and a 32-bit target, and a 64-bit
    /// reader that assumes the 64-bit layout on a 32-bit process reads garbage:
    /// `ProcessBasicInformation.PebBaseAddress` is the *64-bit* PEB even for a
    /// WOW64 process, and the 32-bit `UNICODE_STRING.Buffer` pointer sits at a
    /// different offset. So a 32-bit target is re-queried with
    /// [`PROCESS_WOW64_INFORMATION`] (class 26), which returns its own 32-bit
    /// PEB, and the whole walk then uses 32-bit offsets and a 4-byte pointer
    /// width (issue #2139 review round 1). Returns `None` for anything that
    /// can't be read (a different user's elevated process, a just-exited one),
    /// which is why the diagnosis is best-effort.
    fn read_working_directory(process: Handle) -> Option<String> {
        let mut info: ProcessBasicInformation = unsafe { std::mem::zeroed() };
        let status = unsafe {
            NtQueryInformationProcess(
                process,
                PROCESS_BASIC_INFORMATION,
                &mut info as *mut _ as *mut std::ffi::c_void,
                std::mem::size_of::<ProcessBasicInformation>() as u32,
                std::ptr::null_mut(),
            )
        };
        if status != STATUS_SUCCESS {
            return None;
        }

        let mut wow64: i32 = 0;
        let target_is_32bit = unsafe { IsWow64Process(process, &mut wow64) } != 0 && wow64 != 0;
        // For a 32-bit target, the *own* PEB address (the 32-bit one) comes from
        // the Wow64 information class, not from the basic information above.
        let peb_base_address = if target_is_32bit {
            let mut wow64_peb: usize = 0;
            let status = unsafe {
                NtQueryInformationProcess(
                    process,
                    PROCESS_WOW64_INFORMATION,
                    std::ptr::addr_of_mut!(wow64_peb).cast(),
                    std::mem::size_of::<usize>() as u32,
                    std::ptr::null_mut(),
                )
            };
            if status != STATUS_SUCCESS || wow64_peb == 0 {
                return None;
            }
            wow64_peb
        } else if info.peb_base_address == 0 {
            return None;
        } else {
            info.peb_base_address
        };

        let (peb_params_offset, cwd_offset, pointer_width) = if target_is_32bit {
            (0x10usize, 0x24usize, 4usize)
        } else {
            (0x20usize, 0x38usize, 8usize)
        };

        // `PEB.ProcessParameters` is a pointer-sized field.
        let mut process_parameters: usize = 0;
        read_memory(
            process,
            (peb_base_address + peb_params_offset) as *const std::ffi::c_void,
            std::ptr::addr_of_mut!(process_parameters).cast(),
            pointer_width,
        )?;
        if process_parameters == 0 {
            return None;
        }

        // `CurrentDirectory` is a `CURDIR`: a UNICODE_STRING (length, capacity,
        // pointer) then a handle pointer. Read the raw bytes and interpret them
        // with the target's pointer width. The pointer's offset differs: the
        // 64-bit layout pads the two `u16` fields out to eight bytes, so
        // `Buffer` sits at offset 8; the 32-bit layout has no padding, so it
        // sits at offset 4 — reading offset 8 there yields the `Handle` field
        // instead, which is why 32-bit holders used to be missed (issue #2139
        // review round 1).
        let mut raw = [0u8; 24];
        read_memory(
            process,
            (process_parameters + cwd_offset) as *const std::ffi::c_void,
            raw.as_mut_ptr().cast(),
            8 + pointer_width,
        )?;
        let length = u16::from_ne_bytes([raw[0], raw[1]]) as usize;
        if length < 2 {
            return None;
        }
        let (buffer_offset, buffer_width) = if target_is_32bit {
            (4usize, 4usize)
        } else {
            (8usize, 8usize)
        };
        let buffer_address = if target_is_32bit {
            u32::from_ne_bytes([
                raw[buffer_offset],
                raw[buffer_offset + 1],
                raw[buffer_offset + 2],
                raw[buffer_offset + 3],
            ]) as usize
        } else {
            u64::from_ne_bytes(
                raw[buffer_offset..buffer_offset + buffer_width]
                    .try_into()
                    .ok()?,
            ) as usize
        };
        if buffer_address == 0 {
            return None;
        }

        let mut utf16 = vec![0u16; length / 2];
        read_memory(
            process,
            buffer_address as *const std::ffi::c_void,
            utf16.as_mut_ptr().cast(),
            utf16.len() * 2,
        )?;
        Some(
            OsString::from_wide(&utf16)
                .to_string_lossy()
                .trim_end_matches('\0')
                .to_string(),
        )
    }

    /// Read exactly `size` bytes from `base` in `process` into `destination`.
    /// # Safety
    /// Callers pass an address obtained from the target's own structures and a
    /// destination of at least `size` bytes. A failure returns `None` rather
    /// than a partial or guessed read.
    fn read_memory(
        process: Handle,
        base: *const std::ffi::c_void,
        destination: *mut std::ffi::c_void,
        size: usize,
    ) -> Option<()> {
        let mut read: usize = 0;
        let status = unsafe { NtReadVirtualMemory(process, base, destination, size, &mut read) };
        if status != STATUS_SUCCESS || read != size {
            None
        } else {
            Some(())
        }
    }

    fn utf16_entry(raw: &[u16; 260]) -> String {
        let end = raw.iter().position(|c| *c == 0).unwrap_or(raw.len());
        OsString::from_wide(&raw[..end])
            .to_string_lossy()
            .to_string()
    }

    /// Wait for a pid to disappear under a bounded budget. A pid the OS no
    /// longer recognises (`ERROR_INVALID_PARAMETER`) counts as gone.
    pub fn wait_for_exit(pid: u32, budget: std::time::Duration) -> bool {
        const ERROR_INVALID_PARAMETER: u32 = 87;
        let deadline = std::time::Instant::now() + budget;
        loop {
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if invalid(handle) {
                if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                    return true;
                }
            } else {
                unsafe { CloseHandle(handle) };
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }
}

// Unix

#[cfg(not(target_os = "windows"))]
mod unix {
    use super::{inside_any, Resident, REASON_EXECUTABLE, REASON_WORKING_DIRECTORY};

    pub fn describe_process(pid: u32) -> (Option<String>, Option<String>) {
        let proc = format!("/proc/{pid}");
        let name = std::fs::read(format!("{proc}/comm"))
            .ok()
            .map(|raw| String::from_utf8_lossy(&raw).trim().to_string());
        (name, read_link(&format!("{proc}/exe")))
    }

    pub fn residents(roots: &[String], our_pid: u32) -> Vec<Resident> {
        let mut found = Vec::new();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return found;
        };
        for entry in entries.flatten() {
            let Some(pid) = entry.file_name().to_string_lossy().parse::<u32>().ok() else {
                continue;
            };
            if pid == our_pid || pid == 0 {
                continue;
            }
            let proc = format!("/proc/{pid}");
            let name = std::fs::read(format!("{proc}/comm"))
                .ok()
                .map(|raw| String::from_utf8_lossy(&raw).trim().to_string());
            let executable = read_link(&format!("{proc}/exe"));
            if let Some(exe) = &executable {
                if inside_any(exe, roots) {
                    found.push(Resident {
                        pid,
                        name: name.clone(),
                        executable_path: executable.clone(),
                        reason: REASON_EXECUTABLE,
                        detail: exe.clone(),
                    });
                }
            }
            if let Some(cwd) = read_link(&format!("{proc}/cwd")) {
                if inside_any(&cwd, roots) {
                    found.push(Resident {
                        pid,
                        name,
                        executable_path: executable,
                        reason: REASON_WORKING_DIRECTORY,
                        detail: cwd,
                    });
                }
            }
        }
        found
    }

    fn read_link(path: &str) -> Option<String> {
        std::fs::canonicalize(path)
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    }

    pub fn kill(pid: u32) {
        let _ = std::process::Command::new("kill")
            .arg("-9")
            .arg(pid.to_string())
            .output();
    }

    pub fn wait_for_exit(pid: u32, budget: std::time::Duration) -> bool {
        let deadline = std::time::Instant::now() + budget;
        loop {
            if std::fs::canonicalize(format!("/proc/{pid}")).is_err() {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }
}

#[cfg(test)]
#[path = "worktree_blockers_tests.rs"]
mod tests;
