use std::collections::HashMap;
use std::panic::Location;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

const COOLDOWN: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Operation {
    DbPoolLease,
    FileWatchSetup,
    GitSubprocess,
    PtyWriteQueue,
}

impl Operation {
    fn threshold(self) -> Duration {
        Duration::from_millis(match self {
            Self::DbPoolLease => 100,
            Self::FileWatchSetup => 1_000,
            Self::GitSubprocess => 2_000,
            Self::PtyWriteQueue => 500,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Self::DbPoolLease => "db_pool_lease",
            Self::FileWatchSetup => "file_watch_setup",
            Self::GitSubprocess => "git_subprocess",
            Self::PtyWriteQueue => "pty_write_queue",
        }
    }
}

#[derive(Default)]
struct RateLimiter {
    last: HashMap<(Operation, &'static Location<'static>), Instant>,
}

impl RateLimiter {
    fn allow(
        &mut self,
        op: Operation,
        site: &'static Location<'static>,
        elapsed: Duration,
        now: Instant,
    ) -> bool {
        if elapsed <= op.threshold() {
            return false;
        }
        let key = (op, site);
        if self
            .last
            .get(&key)
            .is_some_and(|last| now.saturating_duration_since(*last) < COOLDOWN)
        {
            return false;
        }
        self.last.insert(key, now);
        true
    }
}

static LIMITER: LazyLock<Mutex<RateLimiter>> = LazyLock::new(|| Mutex::new(RateLimiter::default()));

pub(crate) fn warn_at(
    op: Operation,
    site: &'static Location<'static>,
    elapsed: Duration,
    context: std::fmt::Arguments<'_>,
) {
    if elapsed <= op.threshold() {
        return;
    }
    let allowed = LIMITER.lock().unwrap_or_else(|err| err.into_inner()).allow(
        op,
        site,
        elapsed,
        Instant::now(),
    );
    if allowed {
        tracing::warn!(
            operation = op.name(),
            elapsed_ms = elapsed.as_millis(),
            threshold_ms = op.threshold().as_millis(),
            call_site = %site,
            %context,
            "slow operation"
        );
    }
}

pub(crate) fn warn_pty_queue(session_id: i64, elapsed: Duration) {
    warn_at(
        Operation::PtyWriteQueue,
        Location::caller(),
        elapsed,
        format_args!("session_id={session_id}"),
    );
}

#[cfg(test)]
mod tests;
