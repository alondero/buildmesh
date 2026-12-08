#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HeldHandle {
    pub pid: u32,
    pub value: usize,
    pub path: String,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct HandleScan {
    pub handles: Vec<HeldHandle>,
    pub complete: bool,
}

pub(crate) fn handles_inside(roots: &[String]) -> Option<HandleScan> {
    #[cfg(target_os = "windows")]
    {
        windows::handles_inside(roots)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = roots;
        None
    }
}

pub(crate) fn close_remote_handle(handle: &HeldHandle, roots: &[String]) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        windows::close_remote_handle(handle, roots)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (handle, roots);
        Err("closing another process's handle is only supported on Windows".to_string())
    }
}

pub(crate) fn process_has_exited(pid: u32) -> bool {
    #[cfg(target_os = "windows")]
    {
        windows::process_has_exited(pid)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = pid;
        false
    }
}

pub(crate) fn can_open_for_delete(path: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        windows::can_open_for_delete(path)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        true
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::{HandleScan, HeldHandle};
    use std::collections::{HashMap, HashSet};
    use std::os::windows::io::AsRawHandle;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    type Handle = *mut std::ffi::c_void;

    const SYSTEM_EXTENDED_HANDLE_INFORMATION: u32 = 64;
    const STATUS_SUCCESS: i32 = 0;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
    const PROCESS_DUP_HANDLE: u32 = 0x0040;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const DUPLICATE_CLOSE_SOURCE: u32 = 0x1;
    const FILE_TYPE_DISK: u32 = 0x1;
    const STILL_ACTIVE: u32 = 259;
    const DELETE: u32 = 0x0001_0000;
    const FILE_SHARE_ALL: u32 = 0x7;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    const LOOKUP_CANCEL_AFTER: Duration = Duration::from_millis(150);
    const LOOKUP_ABANDON_AFTER: Duration = Duration::from_millis(600);
    const SUPERVISOR_TICK: Duration = Duration::from_millis(20);

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct HandleEntry {
        object: usize,
        pid: usize,
        handle: usize,
        granted_access: u32,
        creator_back_trace_index: u16,
        object_type_index: u16,
        handle_attributes: u32,
        reserved: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn DuplicateHandle(
            source_process: Handle,
            source: Handle,
            target_process: Handle,
            target: *mut Handle,
            access: u32,
            inherit: i32,
            options: u32,
        ) -> i32;
        fn GetFileType(file: Handle) -> u32;
        fn GetFinalPathNameByHandleW(file: Handle, path: *mut u16, len: u32, flags: u32) -> u32;
        fn GetExitCodeProcess(process: Handle, exit_code: *mut u32) -> i32;
        fn CancelSynchronousIo(thread: Handle) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQuerySystemInformation(
            class: u32,
            info: *mut std::ffi::c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
    }

    static STALLED: Mutex<Option<HashSet<(u32, usize)>>> = Mutex::new(None);

    fn is_stalled(pid: u32, value: usize) -> bool {
        STALLED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|set| set.contains(&(pid, value)))
    }

    fn mark_stalled(pid: u32, value: usize) {
        STALLED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert_with(HashSet::new)
            .insert((pid, value));
    }

    fn invalid(handle: Handle) -> bool {
        handle.is_null() || handle as isize == -1
    }

    fn snapshot() -> Option<Vec<HandleEntry>> {
        let header = 2 * std::mem::size_of::<usize>();
        let mut bytes: usize = 1 << 24;
        for _ in 0..6 {
            let mut buffer: Vec<u64> = vec![0; bytes.div_ceil(8)];
            let capacity = buffer.len() * 8;
            let mut needed: u32 = 0;
            let status = unsafe {
                NtQuerySystemInformation(
                    SYSTEM_EXTENDED_HANDLE_INFORMATION,
                    buffer.as_mut_ptr().cast(),
                    capacity as u32,
                    &mut needed,
                )
            };
            if status == STATUS_INFO_LENGTH_MISMATCH {
                bytes = (needed as usize).max(bytes) + (bytes / 4);
                continue;
            }
            if status != STATUS_SUCCESS {
                return None;
            }
            let count = buffer[0] as usize;
            let fits = count
                .checked_mul(std::mem::size_of::<HandleEntry>())
                .and_then(|size| size.checked_add(header))
                .is_some_and(|size| size <= capacity);
            if !fits {
                return None;
            }
            let entries = unsafe {
                std::slice::from_raw_parts(
                    buffer
                        .as_ptr()
                        .cast::<u8>()
                        .add(header)
                        .cast::<HandleEntry>(),
                    count,
                )
            };
            return Some(entries.to_vec());
        }
        None
    }

    fn path_of(handle: Handle) -> Option<String> {
        if unsafe { GetFileType(handle) } != FILE_TYPE_DISK {
            return None;
        }
        let mut buffer = vec![0u16; 1024];
        for _ in 0..2 {
            let written = unsafe {
                GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 0)
            } as usize;
            if written == 0 {
                return None;
            }
            if written < buffer.len() {
                return Some(super::super::plain_path(&String::from_utf16_lossy(
                    &buffer[..written],
                )));
            }
            buffer = vec![0u16; written + 1];
        }
        None
    }

    struct Progress {
        index: AtomicUsize,
        busy_since_ms: AtomicU64,
        owner: AtomicUsize,
    }

    const IDLE: u64 = u64::MAX;

    struct Shared {
        candidates: Vec<(u32, usize)>,
        roots: Vec<String>,
        found: Mutex<Vec<HeldHandle>>,
        progress: Progress,
        skipped: AtomicBool,
        began: Instant,
    }

    fn resolve(shared: &Shared, from: usize, owner: usize) {
        let mut processes: HashMap<u32, Handle> = HashMap::new();
        let own_pid = std::process::id();
        let replaced = || shared.progress.owner.load(Ordering::SeqCst) != owner;
        for (index, &(pid, value)) in shared.candidates.iter().enumerate().skip(from) {
            if replaced() {
                break;
            }
            if is_stalled(pid, value) {
                shared.skipped.store(true, Ordering::SeqCst);
                continue;
            }
            let source = *processes.entry(pid).or_insert_with(|| {
                if pid == own_pid {
                    unsafe { GetCurrentProcess() }
                } else {
                    unsafe { OpenProcess(PROCESS_DUP_HANDLE, 0, pid) }
                }
            });
            if invalid(source) && pid != own_pid {
                continue;
            }
            let mut duplicate: Handle = std::ptr::null_mut();
            let duplicated = unsafe {
                DuplicateHandle(
                    source,
                    value as Handle,
                    GetCurrentProcess(),
                    &mut duplicate,
                    0,
                    0,
                    0,
                )
            };
            if duplicated == 0 {
                continue;
            }
            shared.progress.index.store(index, Ordering::SeqCst);
            shared
                .progress
                .busy_since_ms
                .store(shared.began.elapsed().as_millis() as u64, Ordering::SeqCst);
            let path = path_of(duplicate);
            unsafe { CloseHandle(duplicate) };
            if replaced() {
                break;
            }
            shared.progress.busy_since_ms.store(IDLE, Ordering::SeqCst);
            if let Some(path) = path {
                if shared
                    .roots
                    .iter()
                    .any(|root| super::super::is_inside(&path, root))
                {
                    shared
                        .found
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(HeldHandle { pid, value, path });
                }
            }
        }
        for (pid, handle) in processes {
            if pid != own_pid && !invalid(handle) {
                unsafe { CloseHandle(handle) };
            }
        }
    }

    pub fn handles_inside(roots: &[String]) -> Option<HandleScan> {
        let probe = std::fs::File::open(std::env::current_exe().ok()?).ok()?;
        let probe_value = probe.as_raw_handle() as usize;
        let own_pid = std::process::id() as usize;
        let entries = snapshot()?;
        let file_type = entries
            .iter()
            .find(|entry| entry.pid == own_pid && entry.handle == probe_value)
            .map(|entry| entry.object_type_index)?;
        let candidates: Vec<(u32, usize)> = entries
            .iter()
            .filter(|entry| entry.object_type_index == file_type)
            .filter(|entry| entry.pid != 0 && entry.pid != 4)
            .filter(|entry| !(entry.pid == own_pid && entry.handle == probe_value))
            .map(|entry| (entry.pid as u32, entry.handle))
            .collect();
        drop(entries);
        drop(probe);

        let shared = Arc::new(Shared {
            candidates,
            roots: roots.to_vec(),
            found: Mutex::new(Vec::new()),
            progress: Progress {
                index: AtomicUsize::new(0),
                busy_since_ms: AtomicU64::new(IDLE),
                owner: AtomicUsize::new(0),
            },
            skipped: AtomicBool::new(false),
            began: Instant::now(),
        });

        let mut complete = true;
        let mut from = 0usize;
        let mut owner = 0usize;
        loop {
            let worker_shared = Arc::clone(&shared);
            let worker = std::thread::Builder::new()
                .name("worktree-handle-scan".to_string())
                .spawn(move || resolve(&worker_shared, from, owner))
                .ok()?;
            let mut cancelled_at: Option<usize> = None;
            let abandoned = loop {
                if worker.is_finished() {
                    break None;
                }
                std::thread::sleep(SUPERVISOR_TICK);
                let busy_since = shared.progress.busy_since_ms.load(Ordering::SeqCst);
                if busy_since == IDLE {
                    continue;
                }
                let index = shared.progress.index.load(Ordering::SeqCst);
                let spent = shared
                    .began
                    .elapsed()
                    .saturating_sub(Duration::from_millis(busy_since));
                if spent >= LOOKUP_ABANDON_AFTER && cancelled_at == Some(index) {
                    break Some(index);
                }
                if spent >= LOOKUP_CANCEL_AFTER && cancelled_at != Some(index) {
                    unsafe { CancelSynchronousIo(worker.as_raw_handle() as Handle) };
                    cancelled_at = Some(index);
                }
            };
            match abandoned {
                None => {
                    let _ = worker.join();
                    break;
                }
                Some(index) => {
                    let (pid, value) = shared.candidates[index];
                    mark_stalled(pid, value);
                    complete = false;
                    owner += 1;
                    shared.progress.owner.store(owner, Ordering::SeqCst);
                    shared.progress.busy_since_ms.store(IDLE, Ordering::SeqCst);
                    tracing::debug!(
                        "worktree handle scan: handle {value:#x} of process {pid} did not answer; skipping it"
                    );
                    from = index + 1;
                    if from >= shared.candidates.len() {
                        break;
                    }
                }
            }
        }

        let handles = shared
            .found
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let complete = complete && !shared.skipped.load(Ordering::SeqCst);
        Some(HandleScan { handles, complete })
    }

    pub fn close_remote_handle(handle: &HeldHandle, roots: &[String]) -> Result<(), String> {
        if handle.pid == std::process::id() {
            return Err("refusing to close one of Buildmesh's own handles".to_string());
        }
        let source = unsafe { OpenProcess(PROCESS_DUP_HANDLE, 0, handle.pid) };
        if invalid(source) {
            return Err(format!("could not open process {}", handle.pid));
        }
        let result = (|| {
            let mut probe: Handle = std::ptr::null_mut();
            let duplicated = unsafe {
                DuplicateHandle(
                    source,
                    handle.value as Handle,
                    GetCurrentProcess(),
                    &mut probe,
                    0,
                    0,
                    0,
                )
            };
            if duplicated == 0 {
                return Err(format!(
                    "handle {:#x} of process {} is already closed",
                    handle.value, handle.pid
                ));
            }
            let current = path_of(probe);
            unsafe { CloseHandle(probe) };
            let still_inside = current
                .as_deref()
                .is_some_and(|path| roots.iter().any(|root| super::super::is_inside(path, root)));
            if !still_inside {
                return Err(format!(
                    "handle {:#x} of process {} no longer points inside the worktree",
                    handle.value, handle.pid
                ));
            }
            let mut taken: Handle = std::ptr::null_mut();
            let closed = unsafe {
                DuplicateHandle(
                    source,
                    handle.value as Handle,
                    GetCurrentProcess(),
                    &mut taken,
                    0,
                    0,
                    DUPLICATE_CLOSE_SOURCE,
                )
            };
            if closed == 0 {
                return Err(format!(
                    "Windows refused to close handle {:#x} of process {}",
                    handle.value, handle.pid
                ));
            }
            unsafe { CloseHandle(taken) };
            Ok(())
        })();
        unsafe { CloseHandle(source) };
        result
    }

    pub fn process_has_exited(pid: u32) -> bool {
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if invalid(process) {
            return false;
        }
        let mut code: u32 = STILL_ACTIVE;
        let read = unsafe { GetExitCodeProcess(process, &mut code) };
        unsafe { CloseHandle(process) };
        read != 0 && code != STILL_ACTIVE
    }

    pub fn can_open_for_delete(path: &str) -> bool {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .access_mode(DELETE)
            .share_mode(FILE_SHARE_ALL)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .is_ok()
    }
}
