//! macOS probe: `proc_listallpids` + `proc_pidinfo(PROC_PIDTASKALLINFO)` for
//! the process table, `host_statistics` for machine CPU and memory.
//!
//! Task CPU times are in Mach absolute-time units (nanoseconds on Intel, a
//! timebase ratio on Apple silicon). Processes of other users refuse
//! `proc_pidinfo`; they are absent from the table, which is fine because
//! only Buildmesh's own trees are attributed per process.

#![allow(deprecated)] // `mach_host_self`/`mach_timebase_info` live on in libc.

use std::ffi::c_void;
use std::mem::size_of;

use super::model::{ProcessRow, SystemReading};

pub(super) struct Probe {
    host: libc::mach_port_t,
    numer: u64,
    denom: u64,
    page_bytes: u64,
    memory_total: u64,
}

impl Probe {
    pub(super) fn new() -> Self {
        // SAFETY: plain reads of host configuration into valid locals. The
        // host port is taken once and kept for the process lifetime.
        unsafe {
            let mut timebase = libc::mach_timebase_info { numer: 1, denom: 1 };
            libc::mach_timebase_info(&mut timebase);
            let mut memory_total: u64 = 0;
            let mut size = size_of::<u64>();
            libc::sysctlbyname(
                c"hw.memsize".as_ptr(),
                (&mut memory_total as *mut u64).cast::<c_void>(),
                &mut size,
                std::ptr::null_mut(),
                0,
            );
            Self {
                host: libc::mach_host_self(),
                numer: u64::from(timebase.numer.max(1)),
                denom: u64::from(timebase.denom.max(1)),
                page_bytes: u64::try_from(libc::sysconf(libc::_SC_PAGESIZE)).unwrap_or(4096),
                memory_total,
            }
        }
    }

    pub(super) fn system(&self) -> Option<SystemReading> {
        // SAFETY: each statistics struct is passed with its documented count
        // in `integer_t` units.
        unsafe {
            let mut cpu: libc::host_cpu_load_info = std::mem::zeroed();
            let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
            if libc::host_statistics(
                self.host,
                libc::HOST_CPU_LOAD_INFO,
                (&mut cpu as *mut libc::host_cpu_load_info).cast(),
                &mut count,
            ) != libc::KERN_SUCCESS
            {
                return None;
            }
            let mut vm: libc::vm_statistics64 = std::mem::zeroed();
            let mut vm_count = libc::HOST_VM_INFO64_COUNT;
            if libc::host_statistics64(
                self.host,
                libc::HOST_VM_INFO64,
                (&mut vm as *mut libc::vm_statistics64).cast(),
                &mut vm_count,
            ) != libc::KERN_SUCCESS
            {
                return None;
            }
            let ticks = cpu.cpu_ticks.map(u64::from);
            let idle = ticks[libc::CPU_STATE_IDLE as usize];
            let total: u64 = ticks.iter().sum();
            let free_pages = u64::from(vm.free_count)
                + u64::from(vm.inactive_count)
                + u64::from(vm.speculative_count);
            Some(SystemReading {
                logical_cores: std::thread::available_parallelism()
                    .map(|n| n.get() as u32)
                    .unwrap_or(1),
                cpu_busy: total.saturating_sub(idle),
                cpu_total: total,
                memory_total: self.memory_total,
                memory_available: (free_pages * self.page_bytes).min(self.memory_total),
            })
        }
    }

    pub(super) fn processes(&self, _self_pid: u32) -> Vec<ProcessRow> {
        // SAFETY: the pid buffer is sized from the first call (with slack for
        // processes started in between) and the returned count is clamped to
        // it; each `proc_taskallinfo` is passed with its exact size.
        unsafe {
            let estimate = libc::proc_listallpids(std::ptr::null_mut(), 0);
            if estimate <= 0 {
                return Vec::new();
            }
            let mut pids = vec![0 as libc::c_int; estimate as usize + 64];
            let bytes = (pids.len() * size_of::<libc::c_int>()) as libc::c_int;
            let listed = libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes);
            if listed <= 0 {
                return Vec::new();
            }
            pids.truncate((listed as usize).min(pids.len()));
            let mut rows = Vec::with_capacity(pids.len());
            for pid in pids.into_iter().filter(|pid| *pid > 0) {
                let mut info: libc::proc_taskallinfo = std::mem::zeroed();
                let size = size_of::<libc::proc_taskallinfo>() as libc::c_int;
                if libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTASKALLINFO,
                    0,
                    (&mut info as *mut libc::proc_taskallinfo).cast(),
                    size,
                ) != size
                {
                    continue;
                }
                let comm = &info.pbsd.pbi_comm;
                let end = comm.iter().position(|c| *c == 0).unwrap_or(comm.len());
                let name: Vec<u8> = comm[..end].iter().map(|c| *c as u8).collect();
                let units = info.ptinfo.pti_total_user + info.ptinfo.pti_total_system;
                rows.push(ProcessRow {
                    pid: pid as u32,
                    ppid: info.pbsd.pbi_ppid,
                    session: None,
                    name: String::from_utf8_lossy(&name).into_owned(),
                    cpu_ns: Some(units.saturating_mul(self.numer) / self.denom),
                    memory_bytes: Some(info.ptinfo.pti_resident_size),
                });
            }
            rows
        }
    }
}
