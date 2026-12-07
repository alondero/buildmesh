//! A size-bounded, self-rotating file writer, used for both the diagnostics
//! log and the main tracing log.
//!
//! Both logs exist to help diagnose a disk-fill / resource grind, so neither
//! may *cause* one: each file is capped at a byte limit and a bounded number
//! of rotated generations is kept, bounding total on-disk size to
//! `max_bytes * (keep + 1)`. Rotation is by **bytes**, not time — a single
//! `debug`-level build storm can write a lot in one wall-clock hour, so a
//! time-based cap (e.g. hourly files) would not actually bound the size.
//!
//! The core is a plain [`std::io::Write`] so it can back the main log's
//! synchronous [`SharedLog`](crate::startup) wrapper (which keeps its fixed
//! `buildmesh.log` name — the `/use`, `/verify`, `/verify-ui` skills and the
//! `scripts/*log*.ps1` helpers tail that exact path). The diagnostics sampler
//! additionally uses [`RotatingWriter::write_line`], which prepends a
//! timestamp and periodically `sync_all`s so the timeline survives a hard
//! reboot.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const DIAG_MAX_BYTES: u64 = 16 * 1024 * 1024;
/// Default rotated generations to keep for the diagnostics log.
pub const DIAG_KEEP: usize = 1;

/// `sync_all` cadence in lines for [`write_line`]. Per-line `sync_all` would
/// stall the writer on a thrashing disk (exactly when we most need to keep
/// sampling); flushing every line but fsyncing every Nth bounds worst-case
/// loss to N samples while avoiding the stall.
const SYNC_EVERY: u64 = 6;

pub struct RotatingWriter {
    path: PathBuf,
    file: File,
    written: u64,
    max_bytes: u64,
    keep: usize,
    lines_since_sync: u64,
    rotation_header: Option<String>,
    pending_header: Option<String>,
    byte_counter: Option<&'static AtomicU64>,
}

impl RotatingWriter {
    /// Open (creating if absent, appending if present) with explicit limits.
    pub fn with_limits(path: PathBuf, max_bytes: u64, keep: usize) -> std::io::Result<Self> {
        recover_rotation(&path, &generation_path(&path, 0))?;
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let written = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            path,
            file,
            written,
            max_bytes,
            keep,
            lines_since_sync: 0,
            rotation_header: None,
            pending_header: None,
            byte_counter: None,
        })
    }

    pub(super) fn with_byte_counter(mut self, counter: &'static AtomicU64) -> Self {
        self.byte_counter = Some(counter);
        self
    }

    /// Open the diagnostics log with its default limits.
    pub fn open(path: PathBuf) -> std::io::Result<Self> {
        Self::with_limits(path, DIAG_MAX_BYTES, DIAG_KEEP)
    }

    pub fn open_session(path: PathBuf, build_fields: &str) -> std::io::Result<Self> {
        let mut writer = Self::open(path)?;
        writer.start_session(build_fields)?;
        Ok(writer)
    }

    pub(super) fn start_session(&mut self, build_fields: &str) -> std::io::Result<()> {
        let line = stamp_line(&format!("DIAG session_start {build_fields}"));
        self.file.write_all(line.as_bytes())?;
        self.file.flush()?;
        self.record_write(line.len());
        self.rotation_header = Some(format!("DIAG build_stamp {build_fields}"));
        Ok(())
    }

    /// Write one diagnostics line (a trailing newline is added). Prepends an
    /// RFC3339 UTC timestamp so the log is self-describing without a paired
    /// subscriber. Flushes every line and `sync_all`s every [`SYNC_EVERY`].
    pub fn write_line(&mut self, line: &str) -> std::io::Result<()> {
        let stamped = stamp_line(line);
        self.write_all(stamped.as_bytes())?;
        self.flush()?;
        self.lines_since_sync += 1;
        if self.lines_since_sync >= SYNC_EVERY {
            let _ = self.file.sync_all();
            self.lines_since_sync = 0;
        }
        Ok(())
    }

    /// Write one line and flush it all the way to the disk.
    ///
    /// `write_line`'s `sync_all` cadence is every [`SYNC_EVERY`] lines, which
    /// is right for a continuous sampler that must not stall on a thrashing
    /// disk. The renderer health line is written once every ten seconds, so
    /// an fsync per line costs nothing — and the whole point of that log is
    /// to survive the crash or the reboot it is meant to explain.
    pub fn write_line_synced(&mut self, line: &str) -> std::io::Result<()> {
        let stamped = stamp_line(line);
        self.write_all(stamped.as_bytes())?;
        self.flush()?;
        self.file.sync_all()
    }

    /// Force the live file to disk.
    ///
    /// `write_line`'s `sync_all` cadence is every [`SYNC_EVERY`] lines, which is
    /// right for a continuous sampler but not for a record that has to survive
    /// a process ending immediately after it: `panic = "abort"` kills the
    /// process via `__fastfail` and a normal startup failure returns `Err` out
    /// of `setup`, in both cases before the OS file buffer would be flushed.
    /// The startup-failure line and the panic hooks use this for that reason.
    pub fn sync(&mut self) -> std::io::Result<()> {
        self.file.flush()?;
        self.file.sync_all()
    }

    /// Rotate `path` → `path.1` (shuffling existing generations up and dropping
    /// the oldest), then reopen a fresh empty `path`.
    fn rotate(&mut self) -> std::io::Result<()> {
        let staged = generation_path(&self.path, 0);
        recover_rotation(&self.path, &staged)?;
        if fs::rename(&self.path, &staged).is_err() {
            return Ok(());
        }
        let _ = self.file.flush();
        let _ = self.file.sync_all();

        let archived = if self.keep == 0 {
            staged.clone()
        } else {
            let first = generation_path(&self.path, 1);
            if self
                .shift_generations()
                .and_then(|()| fs::rename(&staged, &first))
                .is_err()
            {
                fs::rename(&staged, &self.path)?;
                return Ok(());
            }
            first
        };

        let file = match OpenOptions::new()
            .create_new(true)
            .append(true)
            .open(&self.path)
        {
            Ok(file) => file,
            Err(error) => {
                let _ = fs::rename(&archived, &self.path);
                return Err(error);
            }
        };
        if self.keep == 0 {
            if let Err(error) = fs::remove_file(&archived) {
                drop(file);
                let _ = fs::rename(&archived, &self.path);
                return Err(error);
            }
        }
        self.file = file;
        self.written = 0;
        self.lines_since_sync = 0;
        self.pending_header = self.rotation_header.as_deref().map(stamp_line);
        Ok(())
    }

    fn shift_generations(&self) -> std::io::Result<()> {
        ignore_missing(fs::remove_file(generation_path(&self.path, self.keep)))?;
        for gen in (1..self.keep).rev() {
            let from = generation_path(&self.path, gen);
            let to = generation_path(&self.path, gen + 1);
            ignore_missing(fs::rename(from, to))?;
        }
        Ok(())
    }

    fn record_write(&mut self, written: usize) {
        self.written += written as u64;
        if let Some(counter) = self.byte_counter {
            counter.fetch_add(written as u64, Ordering::Relaxed);
        }
    }
}

impl Write for RotatingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        // Rotate *before* a write that would cross the cap. A single write
        // larger than `max_bytes` still lands (after a rotation) rather than
        // erroring — a lone oversized line is preferable to a dropped log.
        if self.pending_header.is_none()
            && self.written > 0
            && self.written + buf.len() as u64 > self.max_bytes
        {
            self.rotate()?;
        }
        while let Some(header) = &self.pending_header {
            if self.written >= header.len() as u64 {
                self.pending_header = None;
                break;
            }
            match self.file.write(&header.as_bytes()[self.written as usize..]) {
                Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
                Ok(written) => self.record_write(written),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
        let n = self.file.write(buf)?;
        self.record_write(n);
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

fn recover_rotation(path: &Path, staged: &Path) -> std::io::Result<()> {
    if staged.try_exists()? {
        match fs::metadata(path) {
            Ok(metadata) if metadata.len() == 0 => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Ok(_) => return Err(std::io::ErrorKind::AlreadyExists.into()),
            Err(error) => return Err(error),
        }
        fs::rename(staged, path)?;
    }
    Ok(())
}

fn ignore_missing(result: std::io::Result<()>) -> std::io::Result<()> {
    match result {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn stamp_line(line: &str) -> String {
    format!("{} {line}\n", chrono::Utc::now().to_rfc3339())
}

/// `foo.log` + generation `n` → `foo.log.n`.
fn generation_path(path: &Path, gen: usize) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(format!(".{gen}"));
    PathBuf::from(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Unique scratch path per test so cargo's parallel runner can't collide.
    /// PID-prefixed as well: a bare per-test name is unique inside one test
    /// process only, and the shard runner executes several binaries against
    /// the same temp directory at once.
    fn scratch(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("bm-diag-{}-{name}.log", std::process::id()))
    }

    fn cleanup(path: &Path, keep: usize) {
        let _ = std::fs::remove_file(path);
        for gen in 1..=keep + 2 {
            let _ = std::fs::remove_file(generation_path(path, gen));
        }
    }

    #[test]
    fn generation_path_appends_suffix() {
        let p = Path::new("C:/logs/diagnostics.log");
        assert_eq!(
            generation_path(p, 1),
            PathBuf::from("C:/logs/diagnostics.log.1")
        );
        assert_eq!(
            generation_path(p, 3),
            PathBuf::from("C:/logs/diagnostics.log.3")
        );
    }

    #[test]
    fn writes_are_appended_and_stamped() {
        let path = scratch("append");
        cleanup(&path, 1);
        {
            let mut w = RotatingWriter::open(path.clone()).unwrap();
            w.write_line("DIAG hello=1").unwrap();
            w.write_line("DIAG hello=2").unwrap();
        }
        let contents = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = contents.lines().collect();
        assert_eq!(lines.len(), 2, "both lines must be present");
        assert!(lines[0].contains("DIAG hello=1"));
        assert!(lines[1].contains("DIAG hello=2"));
        // Each line is timestamp-prefixed (RFC3339 starts with a 4-digit year).
        assert!(
            lines[0].split(' ').next().unwrap().len() >= 20,
            "line must be timestamp-prefixed, got: {}",
            lines[0]
        );
        cleanup(&path, 1);
    }

    #[test]
    fn reopen_appends_rather_than_truncates() {
        let path = scratch("reopen");
        cleanup(&path, 1);
        {
            let mut w = RotatingWriter::open(path.clone()).unwrap();
            w.write_line("DIAG first=1").unwrap();
        }
        {
            // A second session (app restart) must not clobber the prior run.
            let mut w = RotatingWriter::open(path.clone()).unwrap();
            w.write_line("DIAG second=1").unwrap();
        }
        let contents = std::fs::read_to_string(&path).unwrap();
        assert!(
            contents.contains("first=1"),
            "prior session must survive reopen"
        );
        assert!(contents.contains("second=1"));
        cleanup(&path, 1);
    }

    /// The safety-critical property: writing past the byte cap rotates the
    /// current file to `.1` and starts a fresh one, so the live file never
    /// exceeds `max_bytes` by more than one line. Keep=1 ⇒ at most `.1` exists.
    #[test]
    fn rotates_at_byte_cap_keeping_one_generation() {
        let path = scratch("rotate-keep1");
        cleanup(&path, 1);
        // Tiny cap so a handful of ~30-byte lines forces rotation.
        let mut w = RotatingWriter::with_limits(path.clone(), 64, 1).unwrap();
        for i in 0..20 {
            w.write_line(&format!("DIAG n={i:04}")).unwrap();
        }
        drop(w);

        let live_len = std::fs::metadata(&path).unwrap().len();
        assert!(
            live_len <= 64 + 64, // cap + one oversized line of slack
            "live file must stay near the cap after rotation, got {live_len} bytes"
        );
        assert!(
            generation_path(&path, 1).exists(),
            "the rotated `.1` generation must exist"
        );
        assert!(
            !generation_path(&path, 2).exists(),
            "keep=1 must never leave a `.2` generation"
        );
        cleanup(&path, 1);
    }

    /// Keep=2 exercises the generation-shuffle loop: repeated rotation must
    /// leave exactly `.1` and `.2`, never `.3`.
    #[test]
    fn rotates_keeping_two_generations_shuffles_and_drops_oldest() {
        let path = scratch("rotate-keep2");
        cleanup(&path, 2);
        let mut w = RotatingWriter::with_limits(path.clone(), 48, 2).unwrap();
        for i in 0..40 {
            w.write_line(&format!("DIAG n={i:04}")).unwrap();
        }
        drop(w);

        assert!(generation_path(&path, 1).exists(), "`.1` must exist");
        assert!(generation_path(&path, 2).exists(), "`.2` must exist");
        assert!(
            !generation_path(&path, 3).exists(),
            "keep=2 must drop the oldest — no `.3`"
        );
        cleanup(&path, 2);
    }
}
