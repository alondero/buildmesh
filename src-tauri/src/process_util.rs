//! Utility for spawning background processes without a visible console window on Windows.

use std::fs::File;
use std::io::{self, Read};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(target_os = "windows")]
const DETACHED_PROCESS: u32 = 0x0000_0008;
#[cfg(target_os = "windows")]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// Create a `Command` that won't flash a console window on Windows.
///
/// On Windows GUI apps (windows_subsystem = "windows"), spawning a console process
/// allocates a new visible console unless CREATE_NO_WINDOW is passed.
pub fn command_no_window(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = cmd;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(target_os = "windows"))]
    {
        cmd
    }
}

/// Create a process that remains alive when its spawning process terminates.
///
/// Used by crash recovery, where both the supervisor and the replacement app
/// must survive the original Buildmesh process disappearing.
pub fn command_detached(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = cmd;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        cmd
    }
    #[cfg(not(target_os = "windows"))]
    {
        cmd
    }
}

/// Create a `git` `Command` that can never stall on an interactive prompt.
///
/// Buildmesh is a GUI app: there is no terminal attached to a `git fetch` /
/// `git pull` shell-out, so a remote that wants credentials would normally
/// make git (or git-credential-manager) sit waiting on input that can never
/// arrive. The child then burns the entire `run_command_with_timeout` budget
/// (30s on the spawn path, 300s on the manual-sync path) — and because the
/// network-facing shell-outs run under the per-Mesh sync lock, every spawn
/// for that mesh queues behind the wedged prompt. Failing fast turns
/// "new nodes take minutes" into an immediate `mesh-sync-warning` toast and
/// a spawn from local HEAD.
///
/// - `GIT_TERMINAL_PROMPT=0` — git errors out instead of prompting on the
///   terminal (`fatal: could not read Username ...`).
/// - `GCM_INTERACTIVE=never` — git-credential-manager returns a failure
///   instead of popping a (possibly hidden) auth dialog.
///
/// Both are no-ops for local-only operations (`worktree add`, `checkout`,
/// `reset`), so every git shell-out routes through here for uniformity.
pub fn git_command() -> Command {
    let mut cmd = command_no_window(git_program());
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("GCM_INTERACTIVE", "never");
    cmd
}

fn git_program() -> std::ffi::OsString {
    if cfg!(windows) {
        if let Some(resolved) = crate::agent::detection::resolve_spawn_binary("git") {
            return prefer_native_git(resolved, &|path| path.is_file()).into_os_string();
        }
    }
    std::ffi::OsString::from("git")
}

fn prefer_native_git(
    git: std::path::PathBuf,
    is_file: &dyn Fn(&std::path::Path) -> bool,
) -> std::path::PathBuf {
    let in_msys_bin = git
        .parent()
        .and_then(std::path::Path::file_name)
        .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("bin"))
        && git
            .ancestors()
            .nth(2)
            .and_then(std::path::Path::file_name)
            .is_some_and(|name| {
                let name = name.to_string_lossy();
                name.eq_ignore_ascii_case("usr") || name.eq_ignore_ascii_case("mingw64")
            });
    if !in_msys_bin {
        return git;
    }
    let Some(root) = git.ancestors().nth(3) else {
        return git;
    };
    let native = root.join("cmd").join("git.exe");
    if is_file(&native) {
        native
    } else {
        git
    }
}

/// Run a `Command` to completion with a wall-clock timeout. If the child
/// hasn't exited by `timeout`, it is killed and reaped, and the function
/// returns an `Err`.
///
/// This exists for the issue #762 follow-up: `git fetch` / `git pull`
/// shell-outs can wedge indefinitely on a half-open connection (laptop
/// sleep/resume, dropped Wi-Fi). Even on the blocking pool (which has
/// ~512 threads, so pool exhaustion is unlikely), a wedged subprocess
/// still leaks a thread forever. The bound here is the resource-leak
/// backstop — the request-side [`crate::services::github`] HTTP client
/// also has its own `.timeout()` for the actual network round-trip, but
/// a stuck `git fetch` shell-out bypasses that.
///
/// **Why polling instead of `tokio::time::timeout`:** the caller (e.g.
/// [`crate::git::sync::do_sync`]) runs on the blocking pool under a
/// per-Mesh mutex, NOT on a tokio worker, so async timeouts aren't
/// available. Polling `try_wait` with a 100ms tick is precise enough for
/// the minute-scale timeouts we use here (a 30s tolerance is well within
/// the 100ms tick) and avoids pulling in an extra dependency.
#[track_caller]
pub fn run_command_with_timeout(
    cmd: Command,
    op_name: &str,
    timeout: Duration,
) -> Result<Output, String> {
    let program = cmd.get_program();
    let git_operation = (program == "git"
        || std::path::Path::new(program)
            .file_stem()
            .is_some_and(|stem| stem == std::ffi::OsStr::new("git")))
    .then(|| git_operation_label(op_name));
    let started = Instant::now();
    let result = run_with_timeout(cmd, op_name, timeout, git_operation);
    if let Some(operation) = git_operation {
        crate::diagnostics::slow::warn_at(
            crate::diagnostics::slow::Operation::GitSubprocess,
            std::panic::Location::caller(),
            started.elapsed(),
            format_args!("command=git {operation}"),
        );
    }
    result
}

fn git_operation_label(op_name: &str) -> &'static str {
    match op_name {
        "git checkout" => "checkout",
        "git clone" => "clone",
        "git fetch" => "fetch",
        "git fetch --prune" => "fetch_prune",
        "git fetch (fork head)" => "fetch_fork_head",
        "git ls-remote" => "ls_remote",
        "git pull" => "pull",
        "git push" => "push",
        "git remote add" => "remote_add",
        "git remote get-url" => "remote_get_url",
        "git remote set-url" => "remote_set_url",
        "git reset --hard" => "reset_hard",
        "git rev-parse" => "rev_parse",
        "git worktree add" => "worktree_add",
        "git worktree move" => "worktree_move",
        _ => "other",
    }
}

fn capture_git_output(cmd: &mut Command) -> io::Result<(File, File)> {
    let stdout = tempfile::NamedTempFile::new()?;
    let stderr = tempfile::NamedTempFile::new()?;
    cmd.stdout(stdout.reopen()?).stderr(stderr.reopen()?);
    Ok((stdout.into_file(), stderr.into_file()))
}

fn read_git_output(file: File) -> io::Result<Vec<u8>> {
    let len = file.metadata()?.len();
    let mut output = Vec::new();
    file.take(len).read_to_end(&mut output)?;
    Ok(output)
}

fn wait_with_deadline(
    child: &mut std::process::Child,
    job: Option<JobHandle>,
    op_name: &str,
    timeout: Duration,
    git_operation: Option<&'static str>,
) -> Result<std::process::ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("{op_name} try_wait failed: {e}"))?
        {
            if let Some(job) = job {
                job.release();
            }
            return Ok(status);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            #[cfg(unix)]
            kill_process_group(child.id());
            match &job {
                Some(job) => job.terminate(),
                None => kill_process_tree(child.id()),
            }
            let _ = child.kill();
            let _ = child.wait();
            if let Some(operation) = git_operation {
                crate::diagnostics::record_git_subprocess_timeout(operation, timeout);
            }
            return Err(format!("{op_name} timed out after {}s", timeout.as_secs()));
        }
        std::thread::sleep(remaining.min(Duration::from_millis(100)));
    }
}

pub fn run_command_logged(
    mut cmd: Command,
    op_name: &str,
    timeout: Duration,
    log: &std::fs::File,
) -> Result<std::process::ExitStatus, String> {
    let clone = |what: &str| {
        log.try_clone()
            .map_err(|e| format!("{op_name} could not open its {what} log: {e}"))
    };
    cmd.stdin(Stdio::null())
        .stdout(clone("output")?)
        .stderr(clone("error")?);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {op_name}: {e}"))?;
    drop(cmd);
    let job = JobHandle::contain(child.id());
    wait_with_deadline(&mut child, job, op_name, timeout, None)
}

fn run_with_timeout(
    mut cmd: Command,
    op_name: &str,
    timeout: Duration,
    git_operation: Option<&'static str>,
) -> Result<Output, String> {
    let capture = if git_operation.is_some() {
        Some(capture_git_output(&mut cmd).map_err(|e| format!("{op_name} capture failed: {e}"))?)
    } else {
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        None
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {op_name}: {e}"))?;
    drop(cmd);
    let job = JobHandle::contain(child.id());
    let status = wait_with_deadline(&mut child, job, op_name, timeout, git_operation)?;

    if let Some((stdout, stderr)) = capture {
        let read =
            |file| read_git_output(file).map_err(|e| format!("{op_name} read output failed: {e}"));
        Ok(Output {
            status,
            stdout: read(stdout)?,
            stderr: read(stderr)?,
        })
    } else {
        child
            .wait_with_output()
            .map_err(|e| format!("{op_name} wait_with_output failed: {e}"))
    }
}

/// The process-group id `kill(2)` should receive for `pid`, or `None` when
/// that call would not mean "this group".
///
/// `0` signals the caller's own group. `-1` signals every process the caller
/// may signal. Both are refused: a verification cancel must not take the
/// rest of the process — on a GitHub-hosted runner, that rest includes the
/// runner agent (issue #2103).
pub(crate) fn process_group_signal_target(pid: u32) -> Option<i32> {
    let pgid = i32::try_from(pid).ok()?;
    if pgid <= 1 {
        None
    } else {
        pgid.checked_neg()
    }
}

/// Signal every member of the process group led by `pid`.
///
/// The child must already be the leader (`CommandExt::process_group(0)`).
/// The signal is `kill(2)` with the whole negative id.
///
/// Do not shell out to procps `kill` for this. Without `--`, Ubuntu 24.04's
/// `kill -KILL -<pid>` keeps only the first digit of the id. A pid whose
/// first digit is 1 becomes `-1`, and that signal reaches every process the
/// user can kill. The `services` shard lost its runner that way once tests
/// ran in parallel and the cancelled verification's pid landed in that range.
pub fn kill_process_group(pid: u32) {
    let Some(target) = process_group_signal_target(pid) else {
        return;
    };
    #[cfg(unix)]
    {
        // SAFETY: `target` is a negative process-group id, never 0 or -1.
        // `kill(2)` delivers a signal; it does not free memory or take a lock.
        unsafe {
            kill(target, SIGKILL);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = target;
    }
}

#[cfg(unix)]
const SIGKILL: i32 = 9;

#[cfg(unix)]
extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

/// Forcefully terminate a process and all of its descendants.
///
/// On Windows, `TerminateProcess` (what portable-pty's `Child::kill` calls)
/// only kills the targeted process. The PTY child is a shell, so the agent CLI
/// it spawns survives and keeps its working directory pinned — which blocks
/// removing the agent's worktree on close. `taskkill /T` walks the whole tree.
///
/// On Unix this is a no-op: closing the PTY master already `SIGHUP`s the
/// foreground process group, and a process's CWD never blocks `rmdir`.
#[cfg(target_os = "windows")]
pub fn kill_process_tree(pid: u32) {
    let _ = command_no_window("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .output();
}

#[cfg(not(target_os = "windows"))]
pub fn kill_process_tree(_pid: u32) {}

/// Kill a process tree the way the agent teardown does: the **Job Object
/// first**, because it is a containment boundary and reaches the detached
/// descendants `taskkill /T` cannot see, then `taskkill /T` and the direct
/// kill as fallbacks for the rare spawn case where job assignment failed.
///
/// The job is terminated whatever the pid is. The shell handle can already be
/// gone - a shell that exited leaves `process_id()` empty - while the
/// descendants it spawned keep running, and those descendants are the
/// processes that pin a worktree's directory. Gating the termination on a pid
/// would let exactly the processes the job exists to contain survive.
///
/// `taskkill /T` alone is not enough for a tree that contains a grandchild
/// (a shell that launched an agent, or a dev server the agent backgrounded):
/// it walks the *live* parent→child links, so a descendant whose parent has
/// already exited is not reached, and it leaves that descendant holding the
/// worktree's directory — which is what blocks a worktree's removal on
/// close.
///
/// Shared by the agent teardown and the worktree-removal regression, so the
/// regression exercises the sequence production uses rather than only its
/// weakest fallback.
pub fn kill_process_tree_contained(job: Option<&JobHandle>, pid: Option<u32>) {
    match (job, pid) {
        (Some(job), _) => job.terminate(),
        (None, Some(pid)) => kill_process_tree(pid),
        (None, None) => {}
    }
}

/// A Windows Job Object that contains an agent's entire process tree.
///
/// `taskkill /T` walks the *live* parent→child links at the instant it runs, so
/// it can never reach a descendant whose parent has already exited — e.g. a dev
/// server the agent launched then orphaned (Claude Code backgrounding `npm run
/// dev`). That orphan keeps the worktree's directory pinned as its CWD, so the
/// deferred worktree removal on close fails indefinitely.
///
/// A Job Object is a *containment boundary*, not a tree walk: every process the
/// contained process spawns after assignment joins the job and cannot escape it,
/// however it detaches. [`terminate`](JobHandle::terminate) then kills the whole
/// set at once, independent of parentage. The job is created kill-on-close, so if
/// buildmesh exits without an orderly shutdown the tree dies with it rather than
/// orphaning a dev server.
///
/// On non-Windows this is an inert handle: closing the PTY master already
/// `SIGHUP`s the foreground process group and a CWD never blocks `rmdir`.
pub struct JobHandle {
    #[cfg(target_os = "windows")]
    handle: isize,
}

#[cfg(target_os = "windows")]
mod job_ffi {
    use std::os::raw::c_void;

    pub type Handle = *mut c_void;

    #[repr(C)]
    pub struct BasicLimitInformation {
        pub per_process_user_time_limit: i64,
        pub per_job_user_time_limit: i64,
        pub limit_flags: u32,
        pub minimum_working_set_size: usize,
        pub maximum_working_set_size: usize,
        pub active_process_limit: u32,
        pub affinity: usize,
        pub priority_class: u32,
        pub scheduling_class: u32,
    }

    #[repr(C)]
    pub struct IoCounters {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    #[repr(C)]
    pub struct ExtendedLimitInformation {
        pub basic_limit_information: BasicLimitInformation,
        pub io_info: IoCounters,
        pub process_memory_limit: usize,
        pub job_memory_limit: usize,
        pub peak_process_memory_used: usize,
        pub peak_job_memory_used: usize,
    }

    pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    pub const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    pub const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION: i32 = 1;
    pub const PROCESS_TERMINATE: u32 = 0x0001;
    pub const PROCESS_SET_QUOTA: u32 = 0x0100;

    /// `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION`: how many processes the job
    /// has seen and how many are running now.
    #[repr(C)]
    pub struct BasicAccountingInformation {
        pub total_user_time: i64,
        pub total_kernel_time: i64,
        pub this_period_total_user_time: i64,
        pub this_period_total_kernel_time: i64,
        pub total_page_fault_count: u32,
        pub total_processes: u32,
        pub active_processes: u32,
        pub total_terminated_processes: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> Handle;
        pub fn SetInformationJobObject(
            job: Handle,
            class: i32,
            info: *const c_void,
            len: u32,
        ) -> i32;
        pub fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        pub fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
        pub fn QueryInformationJobObject(
            job: Handle,
            class: i32,
            info: *mut c_void,
            len: u32,
            return_len: *mut u32,
        ) -> i32;
        pub fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        pub fn CloseHandle(handle: Handle) -> i32;
    }
}

impl JobHandle {
    /// Create a kill-on-close job and assign the process `pid` to it. Every
    /// process `pid` spawns *after* this call joins the job automatically.
    ///
    /// Returns `None` when there's nothing to do (non-Windows) or any OS call
    /// fails (e.g. the process exited, or it's already in an incompatible job);
    /// callers fall back to [`kill_process_tree`].
    ///
    /// Assign as soon as possible after spawn: a child the contained process
    /// spawned *before* assignment isn't pulled in. In the agent pipeline the
    /// contained process is the PTY shell and the assign happens within
    /// microseconds of spawn — long before the shell launches the agent CLI, let
    /// alone any dev server — so the whole tree is covered in practice.
    #[cfg(target_os = "windows")]
    pub fn contain(pid: u32) -> Option<JobHandle> {
        use job_ffi::*;
        use std::ptr;

        // SAFETY: each handle returned is checked for null and freed on every
        // exit path; the limit struct is zero-initialised plain-old-data passed
        // with its exact size.
        unsafe {
            let job = CreateJobObjectW(ptr::null_mut(), ptr::null());
            if job.is_null() {
                return None;
            }

            let mut info: ExtendedLimitInformation = std::mem::zeroed();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                &info as *const _ as *const std::os::raw::c_void,
                std::mem::size_of::<ExtendedLimitInformation>() as u32,
            ) == 0
            {
                CloseHandle(job);
                return None;
            }

            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                CloseHandle(job);
                return None;
            }
            let assigned = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if assigned == 0 {
                CloseHandle(job);
                return None;
            }

            Some(JobHandle {
                handle: job as isize,
            })
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn contain(_pid: u32) -> Option<JobHandle> {
        None
    }

    /// Terminate every process currently in the job.
    #[cfg(target_os = "windows")]
    pub fn terminate(&self) {
        // SAFETY: `handle` is a live job handle owned until `Drop`.
        unsafe {
            job_ffi::TerminateJobObject(self.handle as job_ffi::Handle, 1);
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn terminate(&self) {}

    #[cfg(target_os = "windows")]
    pub fn release(self) {
        use job_ffi::*;
        unsafe {
            let info: ExtendedLimitInformation = std::mem::zeroed();
            SetInformationJobObject(
                self.handle as Handle,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                &info as *const _ as *const std::os::raw::c_void,
                std::mem::size_of::<ExtendedLimitInformation>() as u32,
            );
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn release(self) {}

    /// How many processes are running inside the job right now.
    ///
    /// This is the precise answer to "is the tree still alive?": it counts the
    /// processes, so it covers the ways a process pins a directory that the
    /// other signals miss.
    /// `taskkill /T` cannot see a descendant whose parent already exited, and
    /// a file-handle probe cannot see a process that holds the tree only as
    /// its *working directory* — and that alone is enough to block a
    /// worktree's removal with "the process cannot access the file because
    /// it is being used by another process" (os error 32) (issue #2220).
    ///
    /// `None` when Windows refuses the query, which the caller must read as
    /// "unknown" rather than "empty".
    #[cfg(target_os = "windows")]
    pub fn active_process_count(&self) -> Option<u32> {
        self.basic_accounting().map(|info| info.active_processes)
    }

    #[cfg(target_os = "windows")]
    pub fn total_cpu_time_100ns(&self) -> Option<u64> {
        self.basic_accounting().map(|info| {
            u64::try_from(info.total_user_time).unwrap_or(0)
                + u64::try_from(info.total_kernel_time).unwrap_or(0)
        })
    }

    #[cfg(target_os = "windows")]
    fn basic_accounting(&self) -> Option<job_ffi::BasicAccountingInformation> {
        use job_ffi::*;
        let mut info = BasicAccountingInformation {
            total_user_time: 0,
            total_kernel_time: 0,
            this_period_total_user_time: 0,
            this_period_total_kernel_time: 0,
            total_page_fault_count: 0,
            total_processes: 0,
            active_processes: 0,
            total_terminated_processes: 0,
        };
        let mut returned: u32 = 0;
        // SAFETY: `info` is a `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION`, the
        // layout the queried class documents, and its exact size is passed
        // along with a buffer for the returned length.
        let ok = unsafe {
            QueryInformationJobObject(
                self.handle as Handle,
                JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
                &mut info as *mut BasicAccountingInformation as *mut std::os::raw::c_void,
                std::mem::size_of::<BasicAccountingInformation>() as u32,
                &mut returned,
            )
        };
        (ok != 0).then_some(info)
    }

    #[cfg(not(target_os = "windows"))]
    pub fn active_process_count(&self) -> Option<u32> {
        None
    }

    #[cfg(not(target_os = "windows"))]
    pub fn total_cpu_time_100ns(&self) -> Option<u64> {
        None
    }
}

#[cfg(target_os = "windows")]
impl Drop for JobHandle {
    fn drop(&mut self) {
        // Closing the last handle to a kill-on-close job terminates anything
        // still in it — the backstop for an unclean buildmesh exit.
        // SAFETY: `handle` was created by `CreateJobObjectW` and closed once.
        unsafe {
            job_ffi::CloseHandle(self.handle as job_ffi::Handle);
        }
    }
}

/// Run a worker pass body inside `catch_unwind`, logging the panic and
/// continuing instead of unwinding the long-lived worker thread.
///
/// Issue #1235: every long-lived background worker thread (`autopilot`,
/// `circuits`, coordinator ledger GC) used the shape
/// `loop { run_pass(); sleep(interval); }`. A single unexpected panic deep
/// inside a pass would unwind the whole thread, kill the worker silently,
/// and leave automation stuck forever with the UI showing idle badges. The
/// standard library does NOT restart the thread — once the closure
/// returns (by unwinding) the thread is dead.
///
/// `AssertUnwindSafe` is the documented escape hatch for this: the closure
/// the worker passes (e.g. `|| run_poll_pass(&app)`) owns no `&mut`
/// references that could observe a partially-mutated state across an
/// unwind. Each pass observes + commits + emits through local values;
/// nothing inside is `RefCell`/`MutexGuard` we'd need to defend.
///
/// The panic hook installed in `lib::setup` still fires BEFORE
/// `catch_unwind` catches the unwind, so the thread/backtrace still lands
/// in `panic.log`. This helper adds the worker-name context that the hook
/// alone can't know — without it, a panic deep in a stepper is hard to
/// attribute to autopilot vs. circuits vs. ledger GC.
///
/// Returns `true` if the pass completed normally, `false` if it panicked.
/// Workers ignore the return value; tests use it to assert behaviour.
///
/// **Mutex recovery is intentionally NOT this helper's job.** Each
/// worker-static has its own per-module lock helper
/// (`db::write_conn()`, `services::circuit_worker::lock_circuit_worker_static`,
/// `services::circuit_worker::lock_circuit_worker_static`) introduced
/// in #1224 — those wrap the poison recovery in worker-specific logging.
/// `run_worker_pass` covers the orthogonal concern: keep the THREAD alive
/// when a panic bubbles up.
pub fn run_worker_pass<F: FnOnce()>(name: &str, f: F) -> bool {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(()) => true,
        Err(payload) => {
            let msg = panic_message(&payload);
            tracing::error!(
                "worker '{}' panicked in pass; recovering and continuing: {}",
                name,
                msg
            );
            false
        }
    }
}

/// Best-effort message extraction from a `catch_unwind` payload. Mirrors
/// the logic in `lib::setup`'s panic hook so the log line reads the same
/// way whether the panic hits the hook or this helper.
pub(crate) fn panic_message(payload: &Box<dyn std::any::Any + Send>) -> &str {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        s
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.as_str()
    } else {
        "<non-string panic payload>"
    }
}

#[cfg(test)]
#[path = "process_util_git_timeout_tests.rs"]
mod git_timeout_tests;

#[cfg(test)]
mod tests {
    //! Regression tests for [`run_command_with_timeout`] (issue #762).
    //!
    //! The pre-#762 shell-outs (`git fetch`, `git pull --ff-only`, `gh auth
    //! token`) had no wall-clock bound — a wedged subprocess leaked a
    //! blocking-pool thread indefinitely. The fix wraps each shell-out in
    //! `run_command_with_timeout` which polls `try_wait` and `kill`s the
    //! child on deadline. These tests guard the bound itself: a hang
    //! becomes a deterministic `Err(_)` rather than a CI freeze.
    //!
    //! **Cross-platform:** the tests use the OS-native "sleep then exit"
    //! helper (`timeout` on Windows, `sleep` on Unix) so they don't depend
    //! on POSIX-only tools. Each test runs the helper with a short timeout
    //! and asserts the `Err` arrives within (timeout + slack) so a
    //! regression that turns the bound into a no-op (e.g. someone
    //! accidentally removes the `kill()` call) fails the test instead of
    //! hanging the test runner.

    use super::*;
    use std::time::{Duration, Instant};

    /// A command that hangs for ~N seconds before exiting.
    ///
    /// On Windows, `ping -n N 127.0.0.1` sends one echo per second
    /// (so `-n 30` takes ~29 seconds; we never wait the full duration
    /// because the test's timeout fires first). On Unix, `sleep N` is
    /// the obvious choice.
    ///
    /// `timeout /T /NOBREAK` was tried first but it exits immediately
    /// on Windows when stdin isn't redirected from a console — the
    /// "Input redirection is not supported" error short-circuits
    /// before the timer starts. `ping` has no such constraint.
    fn hang_cmd(secs: u64) -> Command {
        #[cfg(target_os = "windows")]
        {
            let mut c = command_no_window("ping");
            // `-n N` issues N echo requests at 1-second intervals.
            c.args(["-n", &secs.to_string(), "127.0.0.1"]);
            c
        }
        #[cfg(not(target_os = "windows"))]
        {
            let mut c = command_no_window("sleep");
            c.arg(secs.to_string());
            c
        }
    }

    #[test]
    fn run_command_with_timeout_kills_long_running_child() {
        // Killing a real child takes real time, so this test needs a clock
        // — but only just enough of one. Four ordered thresholds separate
        // the cases (issue #2049): the 1s deadline must fire, the kill
        // itself measured up to 3.78s on a loaded 24-core host (the 100ms
        // `try_wait` poll plus `taskkill /F /T` walking the tree), the
        // bound below must clear that with margin, and the child's own
        // lifetime must clear the bound, so "the deadline killed it" and
        // "the child finished on its own" cannot be confused.
        //
        // `hang_cmd` is `ping`/`sleep`, which start in milliseconds — no
        // shell start-up is being measured here.
        const CHILD_LIFETIME: Duration = Duration::from_secs(12);
        // ~2x the worst kill latency measured under load, well under the
        // child's own exit: a "kill is a no-op" regression fails here after
        // ~12s instead of hanging ~29s as before.
        const KILL_BOUND: Duration = Duration::from_secs(8);

        // Spawn a child that would happily run for ~12 seconds. The 1s
        // timeout must fire and the helper must return Err. Without the
        // bound, this test would hang the suite for ~12s.
        let start = Instant::now();
        let result = run_command_with_timeout(hang_cmd(13), "test hang", Duration::from_secs(1));
        let elapsed = start.elapsed();

        // Mechanism: only the deadline path produces this Err, and a child
        // that could not have exited yet rules out a natural completion.
        assert!(result.is_err(), "expected timeout Err, got {result:?}");
        let msg = result.unwrap_err();
        assert!(
            msg.contains("timed out") && msg.contains("test hang"),
            "error must identify the operation and the timeout, got: {msg}"
        );
        assert!(
            elapsed < KILL_BOUND,
            "expected the deadline to kill the child well before its {CHILD_LIFETIME:?} \
             natural exit, took {elapsed:?}"
        );
    }

    #[test]
    fn run_command_with_timeout_returns_output_when_child_exits_early() {
        // A child that exits before the deadline must produce a normal
        // `Ok(Output)` — the helper is NOT a kill-on-everything wrapper,
        // just a deadline guard.
        #[cfg(not(target_os = "windows"))]
        let cmd = {
            let mut c = command_no_window("sleep");
            c.arg("0");
            c
        };
        #[cfg(target_os = "windows")]
        let cmd = {
            // `ping -n 1` takes ~1s; using `cmd /c exit 0` for a true
            // instant exit (no console noise).
            let mut c = command_no_window("cmd");
            c.args(["/c", "exit", "0"]);
            c
        };
        let result = run_command_with_timeout(cmd, "test quick exit", Duration::from_secs(5));
        assert!(
            result.is_ok(),
            "early-exit child should return Ok, got {result:?}"
        );
    }

    /// `git_command` must disable every interactive-prompt channel: a
    /// GUI app's git shell-out that prompts for credentials wedges for the
    /// full `run_command_with_timeout` budget while holding the per-Mesh
    /// sync lock — the "new nodes take minutes" failure mode. Asserting
    /// the env pairs here means a refactor that reverts to a bare
    /// `command_no_window("git")` fails a test instead of re-introducing
    /// the hang.
    #[test]
    fn git_command_disables_interactive_prompts() {
        let cmd = git_command();
        let envs: std::collections::HashMap<_, _> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().to_string(),
                    v.map(|v| v.to_string_lossy().to_string()),
                )
            })
            .collect();
        assert_eq!(
            envs.get("GIT_TERMINAL_PROMPT"),
            Some(&Some("0".to_string())),
            "git must error out instead of prompting on a terminal it doesn't have"
        );
        assert_eq!(
            envs.get("GCM_INTERACTIVE"),
            Some(&Some("never".to_string())),
            "git-credential-manager must fail fast instead of popping an auth dialog"
        );
    }

    #[test]
    fn run_command_with_timeout_surfaces_spawn_failure() {
        // A non-existent program must return Err immediately, NOT block on
        // the timeout. This guards against a regression that wraps the
        // timeout around the spawn too.
        let cmd = command_no_window("this-binary-definitely-does-not-exist-1234567890");
        let start = Instant::now();
        let result = run_command_with_timeout(cmd, "spawn-fail test", Duration::from_secs(5));
        let elapsed = start.elapsed();

        assert!(
            result.is_err(),
            "missing binary should be Err, got {result:?}"
        );
        assert!(
            elapsed < Duration::from_secs(1),
            "spawn failure must short-circuit, took {elapsed:?}"
        );
    }

    // -- run_worker_pass (issue #1235) ----------------------------------
    //
    // These pin the panic-isolation spine used by every long-lived worker
    // thread. The per-worker fault-injection tests (in
    // services::circuit_worker and related workers) exercise the full wiring; here we only
    // pin the helper itself. Mutex-recovery coverage lives with the
    // per-module helpers (`db::write_conn`, `lock_planner_set`,
    // `lock_circuit_worker_static`) introduced by issue #1224.

    #[test]
    fn run_worker_pass_returns_true_on_clean_pass() {
        let mut called = false;
        let ok = run_worker_pass("test-worker", || {
            called = true;
        });
        assert!(ok, "clean pass returns true");
        assert!(called, "closure was actually invoked");
    }

    #[test]
    fn run_worker_pass_swallows_str_panic_and_returns_false() {
        let ok = run_worker_pass("test-worker", || {
            panic!("boom");
        });
        assert!(!ok, "panicking pass returns false (not unwinding)");
    }

    #[test]
    fn run_worker_pass_swallows_string_panic() {
        // Different payload type — confirms the message-extraction
        // branch we share with the panic hook actually fires for both
        // common panic payload shapes.
        let ok = run_worker_pass("test-worker", || {
            let owned: String = "owned boom".to_string();
            panic!("{owned}");
        });
        assert!(!ok);
    }

    #[test]
    fn process_group_signal_keeps_the_full_id_and_never_targets_every_process() {
        // procps without `--` reduces -1003247 to its first digit, -1.
        // -1 means every process the caller may signal, which on CI is the runner.
        assert_eq!(process_group_signal_target(1_003_247), Some(-1_003_247));
        assert_eq!(process_group_signal_target(15_234), Some(-15_234));
        assert_eq!(process_group_signal_target(1), None);
        assert_eq!(process_group_signal_target(0), None);
    }

    /// A bystander in another process group must survive a signal aimed at a
    /// group id procps would have rewritten to -1, and a real group must die.
    #[cfg(unix)]
    #[test]
    fn kill_process_group_signals_only_that_group() {
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;

        let _env = crate::env::ENV_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let spawn = || {
            let mut command = command_no_window("sleep");
            command
                .arg("30")
                .process_group(0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            command
                .spawn()
                .expect("spawn a sleeper in its own process group")
        };
        let mut canary = spawn();
        let mut victim = spawn();

        kill_process_group(1_003_247);
        assert!(
            canary.try_wait().unwrap().is_none(),
            "signalling an absent group whose id starts with 1 must not reach the canary"
        );
        assert!(
            victim.try_wait().unwrap().is_none(),
            "the absent-group signal must not reach the victim either"
        );

        kill_process_group(victim.id());
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut victim_status = victim.try_wait().unwrap();
        while victim_status.is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
            victim_status = victim.try_wait().unwrap();
        }
        assert!(
            victim_status.is_some(),
            "the victim's own process group must receive the signal"
        );
        assert!(
            canary.try_wait().unwrap().is_none(),
            "a process in another group must still be running"
        );
        kill_process_group(canary.id());
        let _ = canary.wait();
        let _ = victim.wait();
    }

    #[test]
    fn run_worker_pass_lets_outer_code_continue_after_a_panic() {
        // The whole point: a worker thread looping with run_worker_pass
        // must NOT die on a single bad pass. Simulate the loop inline.
        // `successes` increments only when the body completes; the
        // panicking tick must NOT bump it.
        let mut successes = 0;
        for tick in 0..3 {
            let _ = run_worker_pass("test-worker", || {
                if tick == 0 {
                    panic!("first tick fails");
                }
                successes += 1;
            });
        }
        assert_eq!(
            successes, 2,
            "ticks 1 + 2 must succeed after tick 0 panicked"
        );
    }
}

#[cfg(test)]
#[path = "process_util_tests.rs"]
mod process_util_tests;
