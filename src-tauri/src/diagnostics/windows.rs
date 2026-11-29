use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{
    CloseHandle, LocalFree, FILETIME, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::ProcessStatus::{
    K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, GetProcessHandleCount, GetProcessTimes,
    GetThreadDescription, GetThreadId, GetThreadTimes, OpenProcess, PROCESS_QUERY_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, THREAD_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Shell::CommandLineToArgvW;

use super::resources::{ChildCounts, ResourceSample, ThreadCpu, WebViewProcess};

const FILETIME_UNITS_PER_SECOND: f64 = 10_000_000.0;
const WEBVIEW_EXE: &str = "msedgewebview2.exe";

struct OwnedHandle(HANDLE);

impl OwnedHandle {
    fn new(raw: HANDLE) -> Option<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(raw))
        }
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[derive(Clone, Copy)]
struct CpuTimes {
    created: u64,
    used: u64,
}

impl CpuTimes {
    fn interval_percent(self, previous: Self, elapsed_secs: f64) -> Option<f64> {
        if self.created != previous.created || elapsed_secs <= 0.0 {
            return None;
        }
        let delta = self.used.checked_sub(previous.used)?;
        Some(100.0 * delta as f64 / FILETIME_UNITS_PER_SECOND / elapsed_secs)
    }
}

#[derive(Default)]
pub(super) struct ResourceSampler {
    threads: HashMap<(u32, u32), CpuTimes>,
    webview: HashMap<u32, (CpuTimes, &'static str)>,
}

impl ResourceSampler {
    pub fn sample(&mut self, elapsed_secs: f64) -> ResourceSample {
        let mut sample = ResourceSample::default();
        let mut next = Self::default();
        let (process, our_pid, snapshot) = unsafe {
            let process = GetCurrentProcess();
            GetProcessHandleCount(process, &mut sample.vitals.handle_count);
            if let Some(mem) = memory(process) {
                sample.vitals.working_set_bytes = mem.WorkingSetSize as u64;
                sample.vitals.private_bytes = mem.PrivateUsage as u64;
            }
            (
                process,
                GetCurrentProcessId(),
                OwnedHandle::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)),
            )
        };
        if let Some(snapshot) = snapshot {
            self.sample_processes(&snapshot, our_pid, elapsed_secs, &mut sample, &mut next);
        }
        self.sample_own_threads(process, our_pid, elapsed_secs, &mut sample, &mut next);
        for renderer in sample
            .webview
            .iter_mut()
            .filter(|process| process.kind == "renderer")
        {
            self.sample_renderer_threads(renderer, elapsed_secs, &mut next);
        }
        *self = next;
        sample
    }

    fn sample_processes(
        &self,
        snapshot: &OwnedHandle,
        our_pid: u32,
        elapsed_secs: f64,
        sample: &mut ResourceSample,
        next: &mut Self,
    ) {
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if unsafe { Process32FirstW(snapshot.0, &mut entry) } == 0 {
            return;
        }
        let mut by_parent: HashMap<u32, Vec<PROCESSENTRY32W>> = HashMap::new();
        loop {
            if entry.th32ProcessID == our_pid {
                sample.vitals.thread_count = entry.cntThreads;
            } else {
                by_parent
                    .entry(entry.th32ParentProcessID)
                    .or_default()
                    .push(entry);
            }
            if unsafe { Process32NextW(snapshot.0, &mut entry) } == 0 {
                break;
            }
        }

        let mut counts = ChildCounts::default();
        let mut seen = HashSet::new();
        let mut frontier = vec![our_pid];
        while let Some(parent) = frontier.pop() {
            for entry in by_parent.get(&parent).into_iter().flatten() {
                let pid = entry.th32ProcessID;
                if !seen.insert(pid) {
                    continue;
                }
                frontier.push(pid);
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&unit| unit == 0)
                    .unwrap_or(entry.szExeFile.len());
                let executable =
                    String::from_utf16_lossy(&entry.szExeFile[..end]).to_ascii_lowercase();
                counts.count(&executable);
                if executable == WEBVIEW_EXE {
                    sample
                        .webview
                        .push(self.sample_webview_process(pid, elapsed_secs, next));
                }
            }
        }
        sample.vitals.child_process_count = seen.len() as u32;
        sample.children = Some(counts);
        sample.webview.sort_unstable_by_key(|process| process.pid);
    }

    fn sample_webview_process(
        &self,
        pid: u32,
        elapsed_secs: f64,
        next: &mut Self,
    ) -> WebViewProcess {
        let mut sample = WebViewProcess {
            pid,
            kind: "unknown",
            percent: None,
            working_set_bytes: None,
            compositor_percent: None,
            renderer_main_percent: None,
        };
        unsafe {
            if let Some(process) =
                OwnedHandle::new(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid))
            {
                sample.working_set_bytes = memory(process.0).map(|mem| mem.WorkingSetSize as u64);
                let times = cpu_times(process.0, GetProcessTimes);
                let previous = times.and_then(|current| {
                    self.webview
                        .get(&pid)
                        .filter(|(last, _)| last.created == current.created)
                });
                sample.kind = match previous {
                    Some((_, kind)) if *kind != "unknown" => kind,
                    _ => webview_kind(&process).unwrap_or("unknown"),
                };
                if let Some(times) = times {
                    sample.percent =
                        previous.and_then(|(last, _)| times.interval_percent(*last, elapsed_secs));
                    next.webview.insert(pid, (times, sample.kind));
                }
            }
        }
        sample
    }

    fn sample_own_threads(
        &self,
        process: HANDLE,
        pid: u32,
        elapsed_secs: f64,
        sample: &mut ResourceSample,
        next: &mut Self,
    ) {
        let mut unnamed: Option<ThreadCpu> = None;
        visit_threads(process, |thread, tid| {
            let name = thread_name(thread);
            let Some((times, percent)) = self.sample_thread(thread, pid, tid, elapsed_secs, next)
            else {
                return;
            };
            let lifetime_secs = times.used as f64 / FILETIME_UNITS_PER_SECOND;
            if name.is_empty() {
                let group = unnamed.get_or_insert_with(|| ThreadCpu {
                    name: "unnamed".into(),
                    tid: None,
                    percent: None,
                    lifetime_secs: 0.0,
                });
                add_percent(&mut group.percent, percent);
                group.lifetime_secs += lifetime_secs;
            } else {
                sample.threads.push(ThreadCpu {
                    name,
                    tid: Some(tid),
                    percent,
                    lifetime_secs,
                });
            }
        });
        sample.threads.extend(unnamed);
        sample.threads.sort_unstable_by(|left, right| {
            right
                .percent
                .unwrap_or(-1.0)
                .total_cmp(&left.percent.unwrap_or(-1.0))
                .then_with(|| right.lifetime_secs.total_cmp(&left.lifetime_secs))
                .then_with(|| left.tid.cmp(&right.tid))
        });
        sample.threads.truncate(5);
    }

    fn sample_renderer_threads(
        &self,
        renderer: &mut WebViewProcess,
        elapsed_secs: f64,
        next: &mut Self,
    ) {
        let Some(process) =
            OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_INFORMATION, 0, renderer.pid) })
        else {
            return;
        };
        let created = unsafe { cpu_times(process.0, GetProcessTimes) }.map(|times| times.created);
        if created.is_none()
            || created
                != next
                    .webview
                    .get(&renderer.pid)
                    .map(|(times, _)| times.created)
        {
            return;
        }
        visit_threads(process.0, |thread, tid| {
            let target = match thread_name(thread).as_str() {
                "Compositor" => &mut renderer.compositor_percent,
                "CrRendererMain" => &mut renderer.renderer_main_percent,
                _ => return,
            };
            if let Some((_, percent)) =
                self.sample_thread(thread, renderer.pid, tid, elapsed_secs, next)
            {
                add_percent(target, percent);
            }
        });
    }

    fn sample_thread(
        &self,
        thread: &OwnedHandle,
        pid: u32,
        tid: u32,
        elapsed_secs: f64,
        next: &mut Self,
    ) -> Option<(CpuTimes, Option<f64>)> {
        let times = unsafe { cpu_times(thread.0, GetThreadTimes) }?;
        let identity = (pid, tid);
        let percent = self
            .threads
            .get(&identity)
            .and_then(|last| times.interval_percent(*last, elapsed_secs));
        next.threads.insert(identity, times);
        Some((times, percent))
    }
}

fn add_percent(total: &mut Option<f64>, percent: Option<f64>) {
    if let Some(percent) = percent {
        *total.get_or_insert(0.0) += percent;
    }
}

unsafe fn memory(process: HANDLE) -> Option<PROCESS_MEMORY_COUNTERS_EX> {
    let mut mem = PROCESS_MEMORY_COUNTERS_EX {
        cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        ..Default::default()
    };
    (K32GetProcessMemoryInfo(
        process,
        (&mut mem as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
        mem.cb,
    ) != 0)
        .then_some(mem)
}

fn visit_threads(process: HANDLE, mut visit: impl FnMut(&OwnedHandle, u32)) {
    let mut current: Option<OwnedHandle> = None;
    loop {
        let mut next = null_mut();
        let previous = current.as_ref().map_or(null_mut(), |thread| thread.0);
        let status = unsafe {
            NtGetNextThread(
                process,
                previous,
                THREAD_QUERY_LIMITED_INFORMATION,
                0,
                0,
                &mut next,
            )
        };
        if status < 0 {
            break;
        }
        let Some(thread) = OwnedHandle::new(next) else {
            break;
        };
        let tid = unsafe { GetThreadId(thread.0) };
        if tid != 0 {
            visit(&thread, tid);
        }
        current = Some(thread);
    }
}

fn thread_name(thread: &OwnedHandle) -> String {
    let mut description = null_mut();
    unsafe {
        if GetThreadDescription(thread.0, &mut description) < 0 || description.is_null() {
            return String::new();
        }
        let name = String::from_utf16_lossy(wide_c_str(description));
        LocalFree(description.cast());
        name
    }
}

type GetTimes = unsafe extern "system" fn(
    HANDLE,
    *mut FILETIME,
    *mut FILETIME,
    *mut FILETIME,
    *mut FILETIME,
) -> i32;

unsafe fn cpu_times(handle: HANDLE, query: GetTimes) -> Option<CpuTimes> {
    let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
    (query(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0).then(|| CpuTimes {
        created: ticks(created),
        used: ticks(kernel) + ticks(user),
    })
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[link(name = "ntdll")]
extern "system" {
    fn NtGetNextThread(
        process: HANDLE,
        previous: HANDLE,
        access: u32,
        attributes: u32,
        flags: u32,
        next: *mut HANDLE,
    ) -> i32;
    fn NtQueryInformationProcess(
        process: HANDLE,
        class: u32,
        output: *mut c_void,
        output_bytes: u32,
        return_bytes: *mut u32,
    ) -> i32;
}

fn webview_kind(process: &OwnedHandle) -> Option<&'static str> {
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    let mut bytes = 0;
    unsafe {
        NtQueryInformationProcess(
            process.0,
            PROCESS_COMMAND_LINE_INFORMATION,
            null_mut(),
            0,
            &mut bytes,
        );
        if (bytes as usize) < size_of::<UnicodeString>() || bytes > 128 * 1024 {
            return None;
        }
        let mut buffer = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
        if NtQueryInformationProcess(
            process.0,
            PROCESS_COMMAND_LINE_INFORMATION,
            buffer.as_mut_ptr().cast(),
            bytes,
            &mut bytes,
        ) < 0
        {
            return None;
        }
        let command = &*buffer.as_ptr().cast::<UnicodeString>();
        let offset = (command.buffer as usize).checked_sub(buffer.as_ptr() as usize)?;
        let length = usize::from(command.length);
        if offset < size_of::<UnicodeString>()
            || offset.checked_add(length)? > std::mem::size_of_val(buffer.as_slice())
            || !offset.is_multiple_of(size_of::<u16>())
            || !length.is_multiple_of(size_of::<u16>())
            || length == 0
        {
            return None;
        }
        let mut terminated =
            std::slice::from_raw_parts(command.buffer, length / size_of::<u16>()).to_vec();
        terminated.push(0);
        let mut argc = 0;
        let argv = CommandLineToArgvW(terminated.as_ptr(), &mut argc);
        if argv.is_null() {
            return None;
        }
        let mut kind = "browser";
        for index in 1..argc {
            let arg = String::from_utf16_lossy(wide_c_str(*argv.add(index as usize)));
            if arg == "--" {
                break;
            }
            if let Some(value) = arg.strip_prefix("--type=") {
                kind = match value {
                    "renderer" => "renderer",
                    "gpu-process" => "gpu-process",
                    "utility" => "utility",
                    "" => "browser",
                    _ => "other",
                };
            }
        }
        LocalFree(argv.cast());
        Some(kind)
    }
}

unsafe fn wide_c_str<'a>(start: *const u16) -> &'a [u16] {
    let mut len = 0;
    while *start.add(len) != 0 {
        len += 1;
    }
    std::slice::from_raw_parts(start, len)
}
