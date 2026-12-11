use std::mem::size_of;

use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, GetSystemTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};

use super::model::{ProcessRow, SystemReading};

const NANOS_PER_FILETIME_UNIT: u64 = 100;

struct OwnedHandle(HANDLE);

impl OwnedHandle {
    fn new(raw: HANDLE) -> Option<Self> {
        (!raw.is_null() && raw != INVALID_HANDLE_VALUE).then_some(Self(raw))
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn filetime(value: FILETIME) -> u64 {
    (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime)
}

pub(super) struct Probe;

impl Probe {
    pub(super) fn new() -> Self {
        Self
    }

    pub(super) fn system(&self) -> Option<SystemReading> {
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut idle, mut kernel, mut user) = (zero, zero, zero);
        let (times_ok, memory) = unsafe {
            let times_ok = GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0;
            let mut memory: MEMORYSTATUSEX = std::mem::zeroed();
            memory.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
            let memory_ok = GlobalMemoryStatusEx(&mut memory) != 0;
            (times_ok, memory_ok.then_some(memory))
        };
        let memory = memory?;
        if !times_ok {
            return None;
        }
        let total = filetime(kernel) + filetime(user);
        Some(SystemReading {
            logical_cores: std::thread::available_parallelism()
                .map(|n| n.get() as u32)
                .unwrap_or(1),
            cpu_busy: total.saturating_sub(filetime(idle)),
            cpu_total: total,
            memory_total: memory.ullTotalPhys,
            memory_available: memory.ullAvailPhys,
        })
    }

    pub(super) fn processes(&self, _self_pid: u32) -> Vec<ProcessRow> {
        let mut rows = Vec::new();
        unsafe {
            let Some(snapshot) = OwnedHandle::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0))
            else {
                return rows;
            };
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snapshot.0, &mut entry) == 0 {
                return rows;
            }
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&unit| unit == 0)
                    .unwrap_or(entry.szExeFile.len());
                rows.push(ProcessRow {
                    pid: entry.th32ProcessID,
                    ppid: entry.th32ParentProcessID,
                    session: None,
                    name: String::from_utf16_lossy(&entry.szExeFile[..end]),
                    cpu_ns: None,
                    memory_bytes: None,
                    start: None,
                });
                if Process32NextW(snapshot.0, &mut entry) == 0 {
                    break;
                }
            }
        }
        rows
    }

    pub(super) fn fill_metrics(&self, rows: &mut [ProcessRow], wanted: impl Fn(u32) -> bool) {
        for row in rows.iter_mut().filter(|row| wanted(row.pid)) {
            unsafe {
                let Some(process) =
                    OwnedHandle::new(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, row.pid))
                else {
                    continue;
                };
                let zero = FILETIME {
                    dwLowDateTime: 0,
                    dwHighDateTime: 0,
                };
                let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
                if GetProcessTimes(process.0, &mut created, &mut exited, &mut kernel, &mut user)
                    != 0
                {
                    row.cpu_ns =
                        Some((filetime(kernel) + filetime(user)) * NANOS_PER_FILETIME_UNIT);
                    row.start = Some(filetime(created));
                }
                let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
                counters.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                if K32GetProcessMemoryInfo(process.0, &mut counters, counters.cb) != 0 {
                    row.memory_bytes = Some(counters.WorkingSetSize as u64);
                }
            }
        }
    }
}

pub(super) fn job_cpu_ns(units: u64) -> u64 {
    units * NANOS_PER_FILETIME_UNIT
}
