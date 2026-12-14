//! Runtime repair for Git symlink placeholders used by Muse on Windows.
//!
//! Windows Git can check out a tracked symlink as a regular file when
//! `core.symlinks=false`. Both the WSL guest and the native Windows binary
//! (Muse 1.3.0+) need to traverse those entries as links before the
//! workspace host starts (ENOTDIR under WSL, os error 267 natively).
//! This module repairs only the two exact links
//! Buildmesh's AI-context portability command records, and only when every
//! identity check proves that the checkout is an untouched placeholder.

#[cfg(target_os = "windows")]
use std::path::{Path, PathBuf};

#[cfg(target_os = "windows")]
const AGENTS_PATH: &str = "AGENTS.md";
#[cfg(target_os = "windows")]
const AGENTS_TARGET: &[u8] = b"CLAUDE.md";
#[cfg(target_os = "windows")]
const SKILLS_PATH: &str = ".agents/skills";
#[cfg(target_os = "windows")]
const SKILLS_TARGET: &[u8] = b"../.claude/skills";
#[cfg(target_os = "windows")]
const TRANSACTION_PREFIX: &str = ".buildmesh-muse-context-";

/// Restore the exact AI-context symlinks needed by a Muse launch on Windows.
///
/// On non-Windows hosts there is no Windows-checkout placeholder to repair,
/// so this is intentionally a no-op. The Windows implementation uses native
/// NT links and a recoverable sibling transaction; it never changes the Git
/// index.
pub fn prepare_muse_context(host_path: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        windows::prepare(host_path)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = host_path;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::*;
    #[cfg(test)]
    use std::cell::RefCell;
    use std::ffi::OsStr;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::{symlink_dir, symlink_file, MetadataExt, OpenOptionsExt};
    use std::time::{Duration, Instant};
    use uuid::Uuid;

    pub(crate) const TEST_FAIL_AFTER_CANDIDATES: u8 = 1;
    pub(crate) const TEST_DELETE_SKILLS_TARGET_BEFORE_VALIDATION: u8 = 2;
    pub(crate) const TEST_HOLD_LOCK_AFTER_ACQUIRE: u8 = 3;
    pub(crate) const TEST_DENY_SYMLINK_CREATION: u8 = 4;

    #[cfg(test)]
    thread_local! {
        static TEST_FAULT: RefCell<Option<u8>> = const { RefCell::new(None) };
    }

    #[cfg(test)]
    pub(crate) fn arm_test_fault(fault: u8) {
        TEST_FAULT.with(|armed| *armed.borrow_mut() = Some(fault));
    }

    #[cfg(test)]
    fn consume_test_fault(fault: u8) -> bool {
        TEST_FAULT.with(|armed| {
            let mut armed = armed.borrow_mut();
            if *armed == Some(fault) {
                *armed = None;
                true
            } else {
                false
            }
        })
    }

    #[cfg(not(test))]
    fn consume_test_fault(_fault: u8) -> bool {
        false
    }

    #[derive(Clone, Copy)]
    struct Spec {
        path: &'static str,
        target: &'static [u8],
        target_is_dir: bool,
    }

    const SPECS: [Spec; 2] = [
        Spec {
            path: AGENTS_PATH,
            target: AGENTS_TARGET,
            target_is_dir: false,
        },
        Spec {
            path: SKILLS_PATH,
            target: SKILLS_TARGET,
            target_is_dir: true,
        },
    ];

    struct Candidate {
        spec: Spec,
        path: PathBuf,
        temp: PathBuf,
        backup: PathBuf,
    }

    pub(super) struct Transaction {
        path: PathBuf,
        file: Option<fs::File>,
    }

    impl Spec {
        fn leaf(self) -> &'static str {
            self.path.rsplit('/').next().unwrap_or(self.path)
        }

        fn candidate_path(self, root: &Path, operation: &str) -> PathBuf {
            let path = root.join(self.path);
            let parent = path.parent().unwrap_or(root);
            parent.join(format!(
                "{TRANSACTION_PREFIX}{operation}-{}.candidate",
                self.leaf()
            ))
        }

        fn backup_path(self, root: &Path, operation: &str) -> PathBuf {
            let path = root.join(self.path);
            let parent = path.parent().unwrap_or(root);
            parent.join(format!(
                "{}{TRANSACTION_PREFIX}{operation}.backup",
                self.leaf()
            ))
        }
    }

    impl Drop for Transaction {
        fn drop(&mut self) {
            let _ = self.file.take();
            let _ = fs::remove_file(&self.path);
        }
    }

    /// How long a launch waits for another launch's repair of the same worktree.
    const LOCK_WAIT_TIMEOUT: Duration = Duration::from_millis(1_520);

    pub(super) fn prepare(host_path: &str) -> Result<(), String> {
        prepare_waiting(host_path, LOCK_WAIT_TIMEOUT)
    }

    /// `prepare` with the lock wait supplied, so a test of serialization can
    /// give waiters a budget no loaded machine exhausts instead of asserting
    /// that four git-heavy critical sections finish inside 1.5 s.
    pub(super) fn prepare_waiting(host_path: &str, lock_wait: Duration) -> Result<(), String> {
        let repo = match git2::Repository::discover(host_path) {
            Ok(repo) => repo,
            Err(_) => return Ok(()),
        };
        let Some(root) = repo.workdir().map(Path::to_path_buf) else {
            return Ok(());
        };
        let root = root
            .canonicalize()
            .map_err(|e| format!("Muse context: cannot resolve worktree root: {e}"))?;
        let admin = repo.path().to_path_buf();
        let Some(transaction) = acquire_transaction(&admin, lock_wait)? else {
            return Err("Muse context repair is already running for this worktree".into());
        };
        let _transaction = transaction;
        if consume_test_fault(TEST_HOLD_LOCK_AFTER_ACQUIRE) {
            std::thread::sleep(Duration::from_millis(150));
        }
        let index = repo
            .index()
            .map_err(|e| format!("Muse context: cannot read Git index: {e}"))?;
        recover_transactions(&repo, &index, &root, &admin)?;

        let operation = Uuid::new_v4().simple().to_string();
        let mut candidates = Vec::new();
        for spec in SPECS {
            if let Some(candidate) = inspect(&repo, &index, &root, spec, &operation)? {
                candidates.push(candidate);
            }
        }
        if candidates.is_empty() {
            return Ok(());
        }

        let manifest = admin.join(format!("{TRANSACTION_PREFIX}{operation}.txn"));
        write_manifest(&manifest)?;
        let mut installed = Vec::new();
        let mut backups_clean = true;
        let result = (|| {
            for candidate in &candidates {
                create_candidate(candidate)?;
            }
            if consume_test_fault(TEST_FAIL_AFTER_CANDIDATES) {
                return Err("test fault after candidate creation".into());
            }
            // Re-read the index after creating candidates. Candidate creation
            // is side-effect free for the tracked paths, and this catches a
            // checkout that changed while the links were being staged.
            let fresh_index = refreshed_index(&repo)?;
            for candidate in &candidates {
                if !still_eligible(&repo, &fresh_index, candidate)? {
                    return Err(format!(
                        "Muse context changed while preparing {}",
                        candidate.spec.path
                    ));
                }
            }
            for candidate in &candidates {
                move_no_replace(&candidate.path, &candidate.backup)?;
                if !placeholder_matches(&candidate.backup, candidate.spec) {
                    let _ = move_no_replace(&candidate.backup, &candidate.path);
                    return Err(format!(
                        "Muse context changed while moving {}",
                        candidate.spec.path
                    ));
                }
                if let Err(error) = move_no_replace(&candidate.temp, &candidate.path) {
                    let _ = move_no_replace(&candidate.backup, &candidate.path);
                    return Err(error);
                }
                installed.push(candidate);
            }
            for candidate in &candidates {
                if candidate.spec.path == SKILLS_PATH
                    && consume_test_fault(TEST_DELETE_SKILLS_TARGET_BEFORE_VALIDATION)
                {
                    let target = candidate
                        .path
                        .parent()
                        .expect("skills alias has a parent")
                        .join("..")
                        .join(".claude/skills");
                    fs::remove_dir_all(target)
                        .map_err(|e| format!("test fault could not remove skills target: {e}"))?;
                }
                validate_installed(candidate)?;
            }
            for candidate in &candidates {
                // The links are now validated and are the committed operation.
                // A backup that cannot be removed is harmless: leave it for
                // the next recovery pass rather than rolling back after
                // another backup has already been deleted.
                if let Err(error) = fs::remove_file(&candidate.backup) {
                    backups_clean = false;
                    tracing::warn!(
                        path = %candidate.backup.display(),
                        "Muse context: leaving transaction backup for recovery: {error}"
                    );
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            rollback(&installed);
            cleanup_candidates(&candidates);
            return Err(error);
        }
        cleanup_candidates(&candidates);
        if backups_clean {
            if let Err(error) = fs::remove_file(&manifest) {
                tracing::warn!(
                    "Muse context: transaction completed but manifest cleanup failed: {error}"
                );
            }
        } else {
            tracing::warn!(
                "Muse context: transaction completed with backups retained for recovery"
            );
        }
        Ok(())
    }

    pub(super) fn acquire_transaction(
        admin: &Path,
        lock_wait: Duration,
    ) -> Result<Option<Transaction>, String> {
        let path = admin.join(format!("{TRANSACTION_PREFIX}lock"));
        const POLL_INTERVAL: Duration = Duration::from_millis(25);
        let deadline = Instant::now() + lock_wait;
        loop {
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .share_mode(0)
                .open(&path)
            {
                Ok(mut file) => {
                    let _ = writeln!(file, "{}", std::process::id());
                    file.sync_all()
                        .map_err(|e| format!("Muse context: cannot flush lock: {e}"))?;
                    return Ok(Some(Transaction {
                        path: path.clone(),
                        file: Some(file),
                    }));
                }
                // A live transaction holding the lock file does surface as
                // `AlreadyExists`. But the exclusive create can fail for other
                // transient reasons on the same path — a filesystem filter, a
                // scanner, a changed ACL — and Windows reports those as a
                // sharing or access-denied error, which no probe of the lock
                // file can tell apart from contention. Treating those as fatal
                // aborted a launch on a transient denial (issue #2173); they
                // are indistinguishable from a busy lock here, so they ride the
                // same bounded retry.
                Err(error)
                    if error.kind() == std::io::ErrorKind::AlreadyExists
                        || lock_is_held(&error) =>
                {
                    // If we can open it exclusively, it is crash residue and
                    // can be removed safely; no age heuristic can mistake a
                    // suspended live process for a stale owner.
                    match OpenOptions::new().read(true).share_mode(0).open(&path) {
                        Ok(file) => {
                            drop(file);
                            let _ = fs::remove_file(&path);
                            continue;
                        }
                        Err(error) if lock_is_held(&error) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => {
                            return Err(format!(
                                "Muse context: cannot inspect transaction lock: {error}"
                            ));
                        }
                    }
                }
                Err(error) => {
                    return Err(format!(
                        "Muse context: cannot acquire transaction lock: {error}"
                    ));
                }
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            std::thread::sleep(POLL_INTERVAL);
        }
    }

    fn recover_transactions(
        repo: &git2::Repository,
        index: &git2::Index,
        root: &Path,
        admin: &Path,
    ) -> Result<(), String> {
        let entries = fs::read_dir(admin)
            .map_err(|e| format!("Muse context: cannot inspect transactions: {e}"))?;
        for entry in entries {
            let entry =
                entry.map_err(|e| format!("Muse context: cannot inspect transaction: {e}"))?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with(TRANSACTION_PREFIX) || !name.ends_with(".txn") {
                continue;
            }
            let operation = &name[TRANSACTION_PREFIX.len()..name.len() - 4];
            for spec in SPECS {
                let path = root.join(spec.path);
                let candidate = spec.candidate_path(root, operation);
                let backup = spec.backup_path(root, operation);
                let candidate_exists = path_exists_any(&candidate);
                let backup_exists = path_exists_any(&backup);
                if !candidate_exists && !backup_exists {
                    continue;
                }
                if !index_matches(repo, index, spec)? {
                    return Err(format!(
                        "Muse context recovery found a changed Git index for {}; preserving transaction files",
                        spec.path
                    ));
                }
                if candidate_exists {
                    if link_matches(&candidate, spec) {
                        remove_link(&candidate, spec).map_err(|e| {
                            format!(
                                "Muse context recovery cannot remove candidate {}: {e}",
                                candidate.display()
                            )
                        })?;
                    } else {
                        return Err(format!(
                            "Muse context recovery found an occupied candidate: {}",
                            candidate.display()
                        ));
                    }
                }
                if !backup_exists {
                    continue;
                }
                if !path_exists_any(&path) {
                    if !placeholder_matches(&backup, spec) {
                        return Err(format!(
                            "Muse context recovery found an invalid backup: {}",
                            backup.display()
                        ));
                    }
                    move_no_replace(&backup, &path)?;
                } else if link_matches(&path, spec) {
                    if !placeholder_matches(&backup, spec) {
                        return Err(format!(
                            "Muse context recovery found an invalid backup: {}",
                            backup.display()
                        ));
                    }
                    if link_traversable(&path, spec) {
                        fs::remove_file(&backup).map_err(|e| {
                            format!("Muse context: cannot discard completed backup: {e}")
                        })?;
                    } else {
                        remove_link(&path, spec).map_err(|e| {
                            format!(
                                "Muse context recovery cannot remove owned link {}: {e}",
                                path.display()
                            )
                        })?;
                        move_no_replace(&backup, &path)?;
                    }
                } else {
                    return Err(format!(
                        "Muse context recovery found an occupied path: {}",
                        path.display()
                    ));
                }
            }
            let _ = fs::remove_file(entry.path());
        }
        Ok(())
    }

    fn inspect(
        repo: &git2::Repository,
        index: &git2::Index,
        root: &Path,
        spec: Spec,
        operation: &str,
    ) -> Result<Option<Candidate>, String> {
        let path = Path::new(spec.path);
        if !index_matches(repo, index, spec)? {
            return Ok(None);
        }

        let full = root.join(path);
        let metadata = match fs::symlink_metadata(&full) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(format!(
                    "Muse context: cannot inspect {}: {error}",
                    spec.path
                ));
            }
        };
        if metadata.file_type().is_symlink() || is_reparse_point(&full) {
            return Ok(None);
        }
        if !metadata.file_type().is_file() {
            return Err(format!(
                "Muse context: preserving non-file placeholder at {}",
                spec.path
            ));
        }
        if fs::read(&full).map_err(|e| e.to_string())? != spec.target {
            return Err(format!(
                "Muse context: preserving {} because its working-tree content differs from the tracked symlink target",
                spec.path
            ));
        }

        let parent = full
            .parent()
            .ok_or_else(|| format!("Muse context: no parent for {}", spec.path))?
            .to_path_buf();
        let parent_meta = fs::symlink_metadata(&parent).map_err(|e| e.to_string())?;
        if !parent_meta.file_type().is_dir()
            || parent_meta.file_type().is_symlink()
            || is_reparse_point(&parent)
        {
            return Err(format!(
                "Muse context: preserving symlinked or invalid parent for {}",
                spec.path
            ));
        }
        let target = parent.join(std::str::from_utf8(spec.target).unwrap());
        let target_meta = match fs::symlink_metadata(&target) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && spec.target_is_dir => {
                // A tracked skills alias can legitimately point at an empty
                // or not-yet-created skills directory: Git cannot represent
                // empty directories. Leave the placeholder untouched and let
                // the launch continue without project skills.
                return Ok(None);
            }
            Err(error) => {
                return Err(format!(
                    "Muse context: target for {} is unavailable: {error}",
                    spec.path
                ));
            }
        };
        if is_reparse_point(&target)
            || target_meta.file_type().is_symlink()
            || target_meta.file_type().is_dir() != spec.target_is_dir
            || (!spec.target_is_dir && !target_meta.file_type().is_file())
        {
            return Err(format!(
                "Muse context: target for {} has an unsupported type",
                spec.path
            ));
        }
        let canonical_target = target.canonicalize().map_err(|e| e.to_string())?;
        if !canonical_target.starts_with(root) {
            return Err(format!(
                "Muse context: target for {} escapes the worktree",
                spec.path
            ));
        }
        let temp = spec.candidate_path(root, operation);
        let backup = spec.backup_path(root, operation);
        Ok(Some(Candidate {
            spec,
            path: full,
            temp,
            backup,
        }))
    }

    fn still_eligible(
        repo: &git2::Repository,
        index: &git2::Index,
        candidate: &Candidate,
    ) -> Result<bool, String> {
        if !index_matches(repo, index, candidate.spec)? {
            return Ok(false);
        }
        let Ok(metadata) = fs::symlink_metadata(&candidate.path) else {
            return Ok(false);
        };
        Ok(metadata.file_type().is_file()
            && !metadata.file_type().is_symlink()
            && !is_reparse_point(&candidate.path)
            && fs::read(&candidate.path).ok().as_deref() == Some(candidate.spec.target))
    }

    fn index_matches(
        repo: &git2::Repository,
        index: &git2::Index,
        spec: Spec,
    ) -> Result<bool, String> {
        let entries: Vec<_> = index
            .iter()
            .filter(|entry| entry.path == spec.path.as_bytes())
            .collect();
        if entries.len() != 1 {
            return Ok(false);
        }
        let entry = &entries[0];
        let stage = (entry.flags >> 12) & 3;
        if stage != 0 || entry.mode != 0o120000 {
            return Ok(false);
        }
        let blob = repo
            .find_blob(entry.id)
            .map_err(|e| format!("Muse context: cannot read {} from Git: {e}", spec.path))?;
        Ok(blob.content() == spec.target)
    }

    pub(crate) fn refreshed_index(repo: &git2::Repository) -> Result<git2::Index, String> {
        let mut index = repo
            .index()
            .map_err(|e| format!("Muse context: cannot read Git index: {e}"))?;
        index
            .read(false)
            .map_err(|e| format!("Muse context: cannot refresh Git index: {e}"))?;
        Ok(index)
    }

    fn lock_is_held(error: &std::io::Error) -> bool {
        matches!(error.kind(), std::io::ErrorKind::PermissionDenied)
            || matches!(error.raw_os_error(), Some(32 | 33))
    }

    fn path_exists_any(path: &Path) -> bool {
        fs::symlink_metadata(path).is_ok()
    }

    fn placeholder_matches(path: &Path, spec: Spec) -> bool {
        let Ok(metadata) = fs::symlink_metadata(path) else {
            return false;
        };
        metadata.file_type().is_file()
            && !metadata.file_type().is_symlink()
            && !is_reparse_point(path)
            && fs::read(path).ok().as_deref() == Some(spec.target)
    }

    fn link_matches(path: &Path, spec: Spec) -> bool {
        let Ok(metadata) = fs::symlink_metadata(path) else {
            return false;
        };
        if !metadata.file_type().is_symlink() {
            return false;
        }
        fs::read_link(path)
            .ok()
            .map(|target| target.to_string_lossy().replace('\\', "/"))
            .is_some_and(|target| target == std::str::from_utf8(spec.target).unwrap())
    }

    fn link_traversable(path: &Path, spec: Spec) -> bool {
        if !link_matches(path, spec) {
            return false;
        }
        if spec.target_is_dir {
            fs::read_dir(path).is_ok()
        } else {
            fs::read(path).is_ok()
        }
    }

    fn remove_link(path: &Path, spec: Spec) -> std::io::Result<()> {
        if spec.target_is_dir {
            fs::remove_dir(path)
        } else {
            fs::remove_file(path)
        }
    }

    fn create_candidate(candidate: &Candidate) -> Result<(), String> {
        if candidate.temp.exists() || candidate.backup.exists() {
            return Err(format!(
                "Muse context transaction name collision at {}",
                candidate.temp.display()
            ));
        }
        // Windows traverses forward-slash directory-link targets as invalid
        // (error 123) even though Git reports them clean, so store the
        // candidate with native separators; comparison normalises back.
        let target = std::str::from_utf8(candidate.spec.target)
            .unwrap()
            .replace('/', "\\");
        // Deterministic stand-in for a host without symlink privilege
        // (Developer Mode off, no SeCreateSymbolicLinkPrivilege): the real
        // `symlink_dir` call below fails with raw os error 1314 there.
        // Firing on the directory candidate (the second one) proves the
        // file candidate staged before it is cleaned up again. The
        // injected error flows through the same production mapper as a
        // real denial, so the remediation text is production behavior,
        // not a mocked string.
        if candidate.spec.target_is_dir && consume_test_fault(TEST_DENY_SYMLINK_CREATION) {
            return Err(symlink_error_message(
                candidate,
                std::io::Error::from_raw_os_error(1314),
            ));
        }
        if candidate.spec.target_is_dir {
            symlink_dir(&target, &candidate.temp)
                .map_err(|e| symlink_error_message(candidate, e))?;
        } else {
            symlink_file(&target, &candidate.temp)
                .map_err(|e| symlink_error_message(candidate, e))?;
        }
        Ok(())
    }

    fn symlink_error_message(candidate: &Candidate, error: std::io::Error) -> String {
        let kind = if candidate.spec.target_is_dir {
            "directory"
        } else {
            "file"
        };
        // Match the denial by raw code, not message text: Windows localises
        // the 1314 description, but the remediation is the same everywhere.
        if error.raw_os_error() == Some(1314) {
            format!(
                "Muse context: cannot create {kind} link: {error} Enable Developer Mode or grant SeCreateSymbolicLinkPrivilege and retry"
            )
        } else {
            format!("Muse context: cannot create {kind} link: {error}")
        }
    }

    fn validate_installed(candidate: &Candidate) -> Result<(), String> {
        let metadata = fs::symlink_metadata(&candidate.path).map_err(|e| e.to_string())?;
        if !metadata.file_type().is_symlink() {
            return Err(format!(
                "Muse context: installed {} is not a link",
                candidate.spec.path
            ));
        }
        let installed_target = fs::read_link(&candidate.path).map_err(|e| e.to_string())?;
        if installed_target.to_string_lossy().replace('\\', "/")
            != std::str::from_utf8(candidate.spec.target).unwrap()
        {
            return Err(format!(
                "Muse context: installed {} has the wrong target",
                candidate.spec.path
            ));
        }
        if !link_traversable(&candidate.path, candidate.spec) {
            return Err(format!("Muse context: cannot read {}", candidate.spec.path));
        }
        Ok(())
    }

    fn rollback(installed: &[&Candidate]) {
        for candidate in installed.iter().rev() {
            // Remove only the exact link this transaction installed. An
            // unexpected replacement remains in place and keeps the backup
            // recoverable for a later, explicit repair attempt.
            if link_matches(&candidate.path, candidate.spec)
                && remove_link(&candidate.path, candidate.spec).is_err()
            {
                continue;
            }
            if placeholder_matches(&candidate.backup, candidate.spec) {
                let _ = move_no_replace(&candidate.backup, &candidate.path);
            }
        }
    }

    fn cleanup_candidates(candidates: &[Candidate]) {
        for candidate in candidates {
            // Candidate names are unique, but preserve an unexpected object
            // if another process occupied one before cleanup.
            if link_matches(&candidate.temp, candidate.spec) {
                let _ = remove_link(&candidate.temp, candidate.spec);
            }
        }
    }

    fn write_manifest(path: &Path) -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|e| format!("Muse context: cannot create transaction manifest: {e}"))?;
        writeln!(file, "version=1").map_err(|e| e.to_string())?;
        file.sync_all()
            .map_err(|e| format!("Muse context: cannot flush transaction manifest: {e}"))
    }

    fn move_no_replace(source: &Path, destination: &Path) -> Result<(), String> {
        let source_display = source.display().to_string();
        let destination_display = destination.display().to_string();
        let source = wide(source.as_os_str());
        let destination = wide(destination.as_os_str());
        let status = unsafe { move_file_ex(source.as_ptr(), destination.as_ptr(), 0) };
        if status == 0 {
            Err(format!(
                "cannot move {source_display} to {destination_display}: {}",
                std::io::Error::last_os_error()
            ))
        } else {
            Ok(())
        }
    }

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn is_reparse_point(path: &Path) -> bool {
        fs::symlink_metadata(path)
            .map(|metadata| metadata.file_attributes() & 0x400 != 0)
            .unwrap_or(false)
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        #[link_name = "MoveFileExW"]
        fn move_file_ex(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
}

#[cfg(test)]
mod tests {
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn non_windows_prepare_is_a_noop() {
        assert!(super::prepare_muse_context("/not-a-real-worktree").is_ok());
    }

    #[cfg(target_os = "windows")]
    fn arm_windows_fault(fault: u8) {
        super::windows::arm_test_fault(fault);
    }

    #[cfg(target_os = "windows")]
    mod windows_tests {
        use super::super::prepare_muse_context;
        use super::arm_windows_fault;
        use crate::agent::provider::{AgentProvider, Platform};
        use crate::models::EnvType;
        use std::os::windows::fs::symlink_dir;
        use std::path::{Path, PathBuf};
        use std::process::{Command, Stdio};
        use tempfile::TempDir;

        fn git(root: &Path, args: &[&str], input: Option<&[u8]>) -> String {
            let mut command = Command::new("git");
            command
                .arg("-C")
                .arg(root)
                .args(args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if input.is_some() {
                command.stdin(Stdio::piped());
            }
            let mut child = command.spawn().unwrap();
            if let Some(input) = input {
                use std::io::Write;
                child.stdin.take().unwrap().write_all(input).unwrap();
            }
            let output = child.wait_with_output().unwrap();
            assert!(
                output.status.success(),
                "git {:?}: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }

        fn fixture() -> TempDir {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            std::fs::create_dir_all(root.join(".claude/skills/probe")).unwrap();
            std::fs::create_dir_all(root.join(".agents")).unwrap();
            std::fs::write(root.join("CLAUDE.md"), b"rules\n").unwrap();
            std::fs::write(root.join(".claude/skills/probe/SKILL.md"), b"skill\n").unwrap();
            std::fs::write(root.join("AGENTS.md"), super::super::AGENTS_TARGET).unwrap();
            std::fs::write(root.join(".agents/skills"), super::super::SKILLS_TARGET).unwrap();
            git(root, &["init", "-q"], None);
            git(root, &["config", "core.symlinks", "false"], None);
            git(root, &["add", "."], None);
            let agents_oid = git(
                root,
                &["hash-object", "-w", "--stdin"],
                Some(super::super::AGENTS_TARGET),
            );
            let skills_oid = git(
                root,
                &["hash-object", "-w", "--stdin"],
                Some(super::super::SKILLS_TARGET),
            );
            git(
                root,
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("120000,{agents_oid},AGENTS.md"),
                ],
                None,
            );
            git(
                root,
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("120000,{skills_oid},.agents/skills"),
                ],
                None,
            );
            git(
                root,
                &[
                    "-c",
                    "user.name=Buildmesh Test",
                    "-c",
                    "user.email=buildmesh-test@example.invalid",
                    "commit",
                    "-qm",
                    "fixture",
                ],
                None,
            );
            temp
        }

        fn transaction_files(
            root: &Path,
            directory: &str,
            suffix: &str,
        ) -> Vec<std::path::PathBuf> {
            std::fs::read_dir(root.join(directory))
                .unwrap()
                .filter_map(|entry| {
                    let path = entry.ok()?.path();
                    let name = path.file_name()?.to_string_lossy();
                    (name.ends_with(suffix)
                        && (name.starts_with(super::super::TRANSACTION_PREFIX)
                            || name.contains(super::super::TRANSACTION_PREFIX)))
                    .then_some(path)
                })
                .collect()
        }

        /// Convert a Windows checkout path to the guest path WSL sees it at.
        fn wsl_guest_path(root: &Path) -> String {
            let output = Command::new("wsl.exe")
                .args([
                    "-d",
                    "Ubuntu",
                    "--exec",
                    "wslpath",
                    "-u",
                    root.to_str().unwrap(),
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "wslpath failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap().trim().to_string()
        }

        /// `git status --porcelain` as the WSL guest sees the checkout.
        fn wsl_git_porcelain(guest_path: &str) -> String {
            let output = Command::new("wsl.exe")
                .args([
                    "-d",
                    "Ubuntu",
                    "--exec",
                    "git",
                    "-C",
                    guest_path,
                    "status",
                    "--porcelain",
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "WSL git status failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }

        #[test]
        fn repairs_exact_windows_checkout_and_is_idempotent() {
            let temp = fixture();
            prepare_muse_context(temp.path().to_str().unwrap()).unwrap();
            assert!(std::fs::symlink_metadata(temp.path().join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(
                std::fs::symlink_metadata(temp.path().join(".agents/skills"))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
            assert!(git(temp.path(), &["status", "--porcelain"], None).is_empty());
            prepare_muse_context(temp.path().to_str().unwrap()).unwrap();
            assert!(git(temp.path(), &["status", "--porcelain"], None).is_empty());
        }

        #[test]
        fn preserves_authored_regular_context() {
            let temp = fixture();
            let oid = git(
                temp.path(),
                &["hash-object", "-w", "--stdin"],
                Some(super::super::AGENTS_TARGET),
            );
            git(
                temp.path(),
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("100644,{oid},AGENTS.md"),
                ],
                None,
            );
            let before = std::fs::read(temp.path().join("AGENTS.md")).unwrap();
            prepare_muse_context(temp.path().to_str().unwrap()).unwrap();
            assert_eq!(
                std::fs::read(temp.path().join("AGENTS.md")).unwrap(),
                before
            );
            assert!(!std::fs::symlink_metadata(temp.path().join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
        }

        #[test]
        fn refuses_modified_placeholder_without_partial_repair() {
            let temp = fixture();
            std::fs::write(temp.path().join("AGENTS.md"), b"user-authored pointer\n").unwrap();
            assert!(prepare_muse_context(temp.path().to_str().unwrap()).is_err());
            assert!(!std::fs::symlink_metadata(temp.path().join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(
                !std::fs::symlink_metadata(temp.path().join(".agents/skills"))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
        }

        #[test]
        fn preserves_absent_alias_without_recreating_it() {
            let temp = fixture();
            std::fs::remove_file(temp.path().join("AGENTS.md")).unwrap();
            prepare_muse_context(temp.path().to_str().unwrap()).unwrap();
            assert!(!temp.path().join("AGENTS.md").exists());
            assert!(
                std::fs::symlink_metadata(temp.path().join(".agents/skills"))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
        }

        #[test]
        fn missing_skills_target_is_non_fatal_and_preserves_placeholder() {
            let temp = fixture();
            let root = temp.path();
            std::fs::remove_dir_all(root.join(".claude/skills")).unwrap();
            git(
                root,
                &["update-index", "--remove", ".claude/skills/probe/SKILL.md"],
                None,
            );
            git(
                root,
                &[
                    "-c",
                    "user.name=Buildmesh Test",
                    "-c",
                    "user.email=buildmesh-test@example.invalid",
                    "commit",
                    "-qm",
                    "empty skills target",
                ],
                None,
            );

            prepare_muse_context(root.to_str().unwrap()).unwrap();

            assert!(std::fs::symlink_metadata(root.join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(!std::fs::symlink_metadata(root.join(".agents/skills"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(
                std::fs::read(root.join(".agents/skills")).unwrap(),
                super::super::SKILLS_TARGET
            );
            assert!(git(root, &["status", "--porcelain"], None).is_empty());
        }

        #[test]
        fn cleans_directory_candidate_after_preinstall_failure() {
            let temp = fixture();
            let root = temp.path();
            arm_windows_fault(super::super::windows::TEST_FAIL_AFTER_CANDIDATES);

            assert!(prepare_muse_context(root.to_str().unwrap()).is_err());
            assert!(!std::fs::symlink_metadata(root.join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(!std::fs::symlink_metadata(root.join(".agents/skills"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(transaction_files(root, ".agents", ".candidate").is_empty());
        }

        #[test]
        fn rolls_back_owned_directory_link_after_validation_failure() {
            let temp = fixture();
            let root = temp.path();
            arm_windows_fault(super::super::windows::TEST_DELETE_SKILLS_TARGET_BEFORE_VALIDATION);

            assert!(prepare_muse_context(root.to_str().unwrap()).is_err());
            assert!(!std::fs::symlink_metadata(root.join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(!std::fs::symlink_metadata(root.join(".agents/skills"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(
                std::fs::read(root.join(".agents/skills")).unwrap(),
                super::super::SKILLS_TARGET
            );
            assert!(transaction_files(root, ".agents", ".backup").is_empty());

            // The failed transaction's manifest is harmless residue. The next
            // launch removes it and leaves the missing target untouched.
            prepare_muse_context(root.to_str().unwrap()).unwrap();
        }

        #[test]
        fn symlink_privilege_denied_leaves_checkout_intact_and_reports_capability() {
            let temp = fixture();
            let root = temp.path();
            arm_windows_fault(super::super::windows::TEST_DENY_SYMLINK_CREATION);

            // The fault fires on the directory candidate, after the file
            // candidate was staged: the error must name the directory link
            // and the staged file candidate must be cleaned up below.
            let error = prepare_muse_context(root.to_str().unwrap()).unwrap_err();
            assert!(
                error.contains("cannot create directory link"),
                "denied repair must fail on the directory candidate, got: {error}"
            );
            assert!(
                error.contains("privilege is not held"),
                "denied repair must name the missing capability, got: {error}"
            );
            assert!(
                error.contains("Developer Mode") && error.contains("SeCreateSymbolicLinkPrivilege"),
                "denied repair must explain remediation, got: {error}"
            );
            for (alias, target) in [
                ("AGENTS.md", super::super::AGENTS_TARGET),
                (".agents/skills", super::super::SKILLS_TARGET),
            ] {
                assert!(
                    !std::fs::symlink_metadata(root.join(alias))
                        .unwrap()
                        .file_type()
                        .is_symlink(),
                    "{alias} must stay a placeholder when links cannot be created"
                );
                assert_eq!(
                    std::fs::read(root.join(alias)).unwrap(),
                    target,
                    "{alias} bytes must be untouched when links cannot be created"
                );
            }
            assert!(git(root, &["status", "--porcelain"], None).is_empty());
            // Non-vacuous: the file candidate was staged before the
            // directory candidate failed, so cleanup really ran.
            assert!(transaction_files(root, ".", ".candidate").is_empty());
            assert!(transaction_files(root, ".agents", ".candidate").is_empty());

            // The failure leaves no partial install behind: the next launch
            // with capability present repairs both aliases.
            prepare_muse_context(root.to_str().unwrap()).unwrap();
            assert!(std::fs::symlink_metadata(root.join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(std::fs::symlink_metadata(root.join(".agents/skills"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(git(root, &["status", "--porcelain"], None).is_empty());
        }

        #[test]
        fn recovers_dangling_owned_directory_link_after_failed_rollback() {
            let temp = fixture();
            let root = temp.path();
            let operation = "failed-rollback";
            let alias = root.join(".agents/skills");
            let backup = root.join(".agents").join(format!(
                "skills{}{operation}.backup",
                super::super::TRANSACTION_PREFIX
            ));
            std::fs::rename(&alias, &backup).unwrap();
            symlink_dir("../.claude/skills", &alias).unwrap();
            std::fs::remove_dir_all(root.join(".claude/skills")).unwrap();
            assert!(std::fs::symlink_metadata(root.join(".claude/skills")).is_err());
            std::fs::write(
                root.join(".git").join(format!(
                    "{}{operation}.txn",
                    super::super::TRANSACTION_PREFIX
                )),
                b"version=1\n",
            )
            .unwrap();

            prepare_muse_context(root.to_str().unwrap()).unwrap();

            assert!(!std::fs::symlink_metadata(&alias)
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(std::fs::read(&alias).unwrap(), super::super::SKILLS_TARGET);
            assert!(!backup.exists());
            assert!(!root
                .join(".git")
                .join(format!(
                    "{}{operation}.txn",
                    super::super::TRANSACTION_PREFIX
                ))
                .exists());
        }

        #[test]
        fn preserves_backup_when_directory_rollback_recovery_is_blocked() {
            let temp = fixture();
            let root = temp.path();
            let operation = "blocked-recovery";
            let alias = root.join(".agents/skills");
            let backup = root.join(".agents").join(format!(
                "skills{}{operation}.backup",
                super::super::TRANSACTION_PREFIX
            ));
            std::fs::rename(&alias, &backup).unwrap();
            std::fs::create_dir(&alias).unwrap();
            std::fs::write(
                root.join(".git").join(format!(
                    "{}{operation}.txn",
                    super::super::TRANSACTION_PREFIX
                )),
                b"version=1\n",
            )
            .unwrap();

            assert!(prepare_muse_context(root.to_str().unwrap()).is_err());
            assert!(alias.is_dir());
            assert_eq!(
                transaction_files(root, ".agents", ".backup").len(),
                1,
                "failed recovery must preserve the directory alias backup"
            );

            std::fs::remove_dir(&alias).unwrap();
            prepare_muse_context(root.to_str().unwrap()).unwrap();
            assert!(std::fs::symlink_metadata(&alias)
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(transaction_files(root, ".agents", ".backup").is_empty());
        }

        #[test]
        fn refreshes_cached_index_from_disk() {
            let temp = fixture();
            let root = temp.path();
            let repo = git2::Repository::discover(root).unwrap();
            let cached = repo.index().unwrap();
            assert_eq!(
                cached
                    .iter()
                    .find(|entry| entry.path == b"AGENTS.md")
                    .unwrap()
                    .mode,
                0o120000
            );
            drop(cached);

            let oid = git(
                root,
                &["hash-object", "-w", "--stdin"],
                Some(super::super::AGENTS_TARGET),
            );
            git(
                root,
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("100644,{oid},AGENTS.md"),
                ],
                None,
            );

            let refreshed = super::super::windows::refreshed_index(&repo).unwrap();
            assert_eq!(
                refreshed
                    .iter()
                    .find(|entry| entry.path == b"AGENTS.md")
                    .unwrap()
                    .mode,
                0o100644
            );
        }

        #[test]
        fn concurrent_launches_are_serialized_and_idempotent() {
            let temp = fixture();
            let root = temp.path().to_path_buf();
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
            let workers = (0..4)
                .map(|worker_id| {
                    let barrier = std::sync::Arc::clone(&barrier);
                    let root = root.clone();
                    std::thread::spawn(move || {
                        barrier.wait();
                        if worker_id == 0 {
                            arm_windows_fault(super::super::windows::TEST_HOLD_LOCK_AFTER_ACQUIRE);
                        }
                        // Waiters get a budget a loaded machine cannot exhaust: the
                        // property is that launches serialize and all succeed, not
                        // that four git-heavy repairs finish inside the 1.5 s the
                        // product allows a real second launch.
                        super::super::windows::prepare_waiting(
                            root.to_str().unwrap(),
                            std::time::Duration::from_secs(120),
                        )
                    })
                })
                .collect::<Vec<_>>();

            for worker in workers {
                worker.join().unwrap().unwrap();
            }
            assert!(std::fs::symlink_metadata(root.join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(std::fs::symlink_metadata(root.join(".agents/skills"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(git(&root, &["status", "--porcelain"], None).is_empty());
        }

        /// A write-denying ACE on a directory, removed again on drop.
        ///
        /// `Drop` order is the point: declared after the `TempDir`, it runs first, so
        /// a panicking assertion still unwinds through the ACE removal before
        /// `TempDir` cleanup meets an undeletable directory — a fixture that
        /// outlives its test holding a deny ACE is the straggler the fixture
        /// guidance warns about.
        struct WriteDeny {
            admin: PathBuf,
        }

        impl WriteDeny {
            fn apply(admin: &Path) -> Self {
                let deny = Self {
                    admin: admin.to_path_buf(),
                };
                deny.icacls(&["/deny", &format!("{}:(W)", account())]);
                deny
            }

            fn lift(&self) {
                self.icacls(&["/remove:d", &account()]);
            }

            fn icacls(&self, args: &[&str]) {
                let output = crate::process_util::command_no_window("icacls")
                    .arg(&self.admin)
                    .args(args)
                    .output()
                    .unwrap_or_else(|e| panic!("icacls {:?} failed to run: {e}", &args[..1]));
                assert!(
                    output.status.success(),
                    "icacls {:?} {}: {}",
                    &args[..1],
                    self.admin.display(),
                    String::from_utf8_lossy(&output.stdout)
                );
            }
        }

        impl Drop for WriteDeny {
            fn drop(&mut self) {
                let user = std::env::var("USERNAME").expect("USERNAME");
                let _ = crate::process_util::command_no_window("icacls")
                    .arg(&self.admin)
                    .args(["/remove:d", &user])
                    .output();
            }
        }

        fn account() -> String {
            std::env::var("USERNAME").expect("USERNAME")
        }

        fn lock_path(admin: &Path) -> PathBuf {
            admin.join(format!("{}lock", super::super::TRANSACTION_PREFIX))
        }

        /// Issue #2173: `concurrent_launches_are_serialized_and_idempotent`
        /// failed under load with `cannot acquire transaction lock: Access is
        /// denied. (os error 5)` — a hard failure, not a wait. The exclusive
        /// create was treated as fatal for every error but `AlreadyExists`,
        /// although a denial from anything transiently touching the path is
        /// indistinguishable from a busy lock and must ride the same budget.
        ///
        /// A deny ACE reproduces the real error code deterministically; both
        /// preconditions are asserted first so the test cannot pass vacuously.
        #[test]
        fn acquire_waits_out_a_refused_create_instead_of_failing() {
            use std::os::windows::fs::OpenOptionsExt;

            let temp = fixture();
            let root = temp.path();
            let admin = root.join(".git");
            let lock = lock_path(&admin);

            // While a lock is merely *held*, Windows still reports
            // ERROR_FILE_EXISTS — so the retry these tests protect is only ever
            // reached through the denial below.
            let held = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .share_mode(0)
                .open(&lock)
                .unwrap();
            let collision = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .share_mode(0)
                .open(&lock)
                .unwrap_err();
            assert_eq!(
                collision.kind(),
                std::io::ErrorKind::AlreadyExists,
                "a held lock must surface as AlreadyExists, or this test proves nothing"
            );
            drop(held);
            let _ = std::fs::remove_file(&lock);

            let deny = WriteDeny::apply(&admin);
            let probe = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .share_mode(0)
                .open(admin.join("probe.lock"));
            assert!(
                probe.is_err(),
                "the deny ACE must actually refuse the create, or the test is a placebo"
            );
            drop(probe);
            let _ = std::fs::remove_file(admin.join("probe.lock"));

            // Release the denial while the acquire loop is waiting on it.
            let admin_for_worker = admin.clone();
            let worker = std::thread::spawn(move || {
                super::super::windows::acquire_transaction(
                    &admin_for_worker,
                    std::time::Duration::from_secs(120),
                )
            });
            std::thread::sleep(std::time::Duration::from_millis(500));
            deny.lift();

            let acquired = worker.join().expect("acquire thread must not panic");
            assert!(
                acquired
                    .expect("a transient denial must not fail the acquire")
                    .is_some(),
                "the lock must be taken once the denial is lifted"
            );
            assert!(!lock.exists(), "the transaction must release its lock file");
        }

        #[test]
        fn a_launch_that_outwaits_a_live_repair_reports_it_and_succeeds_once_released() {
            let temp = fixture();
            let root = temp.path().to_path_buf();
            let admin = root.join(".git");
            let held = super::super::windows::acquire_transaction(
                &admin,
                std::time::Duration::from_secs(5),
            )
            .unwrap()
            .expect("an idle worktree grants the lock");
            // The lock is held for the whole call, so a short wait can only time out.
            let error = super::super::windows::prepare_waiting(
                root.to_str().unwrap(),
                std::time::Duration::from_millis(50),
            )
            .unwrap_err();
            assert_eq!(
                error,
                "Muse context repair is already running for this worktree"
            );
            drop(held);
            super::super::windows::prepare_waiting(
                root.to_str().unwrap(),
                std::time::Duration::from_secs(120),
            )
            .unwrap();
        }

        #[test]
        fn recovery_preserves_backup_when_git_index_changed() {
            let temp = fixture();
            let root = temp.path();
            let backup = root.join(format!(
                "AGENTS.md{}deadbeef.backup",
                super::super::TRANSACTION_PREFIX
            ));
            std::fs::rename(root.join("AGENTS.md"), &backup).unwrap();
            std::fs::write(
                root.join(".git")
                    .join(format!("{}deadbeef.txn", super::super::TRANSACTION_PREFIX)),
                b"version=1\n",
            )
            .unwrap();
            let oid = git(
                root,
                &["hash-object", "-w", "--stdin"],
                Some(super::super::AGENTS_TARGET),
            );
            git(
                root,
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("100644,{oid},AGENTS.md"),
                ],
                None,
            );

            assert!(prepare_muse_context(root.to_str().unwrap()).is_err());
            assert!(!root.join("AGENTS.md").exists());
            assert!(backup.exists());
        }

        #[test]
        #[ignore = "requires authenticated Muse installation in WSL"]
        fn live_muse_exec_uses_the_production_wsl_wrapper_after_repair() {
            let temp = fixture();
            prepare_muse_context(temp.path().to_str().unwrap()).unwrap();
            let guest_path = wsl_guest_path(temp.path());
            let mut recipe =
                crate::agent::provider::adapters::MUSE.spawn_recipe(Platform::Linux, EnvType::Wsl);
            recipe.base_args = vec![
                "exec".into(),
                "--provider".into(),
                "echo".into(),
                "--trust-workspace".into(),
                "--disable-shell".into(),
                "--disable-write".into(),
                "--no-session-log".into(),
                "MUSE_PRODUCTION_PREFLIGHT_OK".into(),
            ];
            let command = crate::agent::spawn_environment::wrap(
                recipe,
                EnvType::Wsl,
                Some("Ubuntu"),
                None,
                &guest_path,
                0,
                false,
            )
            .expect("an unsandboxed command always assembles");
            let argv = command.get_argv();
            let output = Command::new(&argv[0]).args(&argv[1..]).output().unwrap();
            assert!(
                output.status.success(),
                "Muse failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(
                String::from_utf8_lossy(&output.stdout).contains("MUSE_PRODUCTION_PREFLIGHT_OK")
            );
            assert!(std::fs::symlink_metadata(temp.path().join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(
                std::fs::symlink_metadata(temp.path().join(".agents/skills"))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
            assert!(git(temp.path(), &["status", "--porcelain"], None).is_empty());
            assert!(
                wsl_git_porcelain(&guest_path).is_empty(),
                "WSL git must see no changes after the repaired launch"
            );
        }

        #[test]
        #[ignore = "requires native Muse installation on Windows (muse.exe)"]
        fn live_muse_exec_uses_the_production_native_recipe_after_repair() {
            let temp = fixture();
            let root = temp.path();
            prepare_muse_context(root.to_str().unwrap()).unwrap();
            let mut recipe = crate::agent::provider::adapters::MUSE
                .spawn_recipe(Platform::Windows, EnvType::Windows);
            recipe.base_args = vec![
                "exec".into(),
                "--provider".into(),
                "echo".into(),
                "--trust-workspace".into(),
                "--disable-shell".into(),
                "--disable-write".into(),
                "--no-session-log".into(),
                "MUSE_PRODUCTION_NATIVE_PREFLIGHT_OK".into(),
            ];
            let command = crate::agent::spawn_environment::wrap(
                recipe,
                EnvType::Windows,
                None,
                None,
                root.to_str().unwrap(),
                0,
                false,
            )
            .expect("an unsandboxed command always assembles");
            let argv = command.get_argv();
            assert_eq!(
                argv[0].to_string_lossy(),
                "muse.exe",
                "native recipe must spawn muse.exe directly (WindowsShell::Direct)"
            );
            // Replay the production argv in the production working
            // directory. Like the WSL live test above, this runs the
            // binary headless without the PTY layer; the cwd is what
            // points Muse at the repaired fixture.
            let mut child = Command::new(&argv[0]);
            child.args(&argv[1..]);
            if let Some(cwd) = command.get_cwd() {
                child.current_dir(cwd);
            }
            let output = child.output().unwrap();
            assert!(
                output.status.success(),
                "native muse.exe failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(String::from_utf8_lossy(&output.stdout)
                .contains("MUSE_PRODUCTION_NATIVE_PREFLIGHT_OK"));
            assert!(std::fs::symlink_metadata(root.join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(std::fs::symlink_metadata(root.join(".agents/skills"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(git(root, &["status", "--porcelain"], None).is_empty());
        }

        #[test]
        #[ignore = "requires WSL Ubuntu to read the repaired checkout from the guest"]
        fn native_repair_is_clean_from_windows_and_wsl() {
            let temp = fixture();
            let root = temp.path();
            prepare_muse_context(root.to_str().unwrap()).unwrap();
            assert!(std::fs::symlink_metadata(root.join("AGENTS.md"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(std::fs::symlink_metadata(root.join(".agents/skills"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(git(root, &["status", "--porcelain"], None).is_empty());
            let guest_path = wsl_guest_path(root);
            assert!(
                wsl_git_porcelain(&guest_path).is_empty(),
                "WSL git must see no changes after a native repair"
            );
        }
    }
}
