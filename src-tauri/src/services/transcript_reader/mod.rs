//! Harness-owned transcript readers for Node Digest and Circuit enrichment.
//!
//! The public signatures stay stable while each reader owns its location,
//! format parsing and contract fixtures. Shared file windows and result shaping
//! keep unavailable enrichment explicit for every harness.

use adapter::{LocateCtx, TranscriptReader};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use store_cache::{Stamp, StoreCache};
use types::{build_tail, effective_tail, Parsed};

pub(crate) mod adapter;
pub(crate) mod readers;
// Existing lifecycle and session-discovery consumers retain their import paths.
pub(crate) use readers as adapters;
mod file;
pub(crate) mod glance;
pub(crate) mod interruption;
mod native_completion;
pub(crate) mod report_snapshot;
pub mod run_record;
mod store_cache;
#[cfg(test)]
pub(crate) mod test_support;
pub(crate) mod types;
pub(crate) mod uplink;

use file::assistant_revision;
pub(crate) use file::same_assistant_revision;
pub use glance::TranscriptGlance;
pub(crate) use native_completion::{
    read_native_turn_completion, NativeTurnCompletion, NativeTurnSnapshot,
};
pub use run_record::TranscriptRunRecord;
pub(crate) use types::AssistantReport;
pub use types::{TranscriptTail, Turn, UnavailableReason};
// Named by the scrubbing suites, which build a synthetic tail to assert on
// (issue #2450).
#[cfg(test)]
pub use types::ToolCall;

/// A wired on-disk transcript format, selected from the resolved harness id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TranscriptFormat {
    ClaudeCode,
    Cursor,
    Codex,
    CommandCode,
    Agy,
    Grok,
    Muse,
    Mcode,
    OpenCode2,
    Cline,
    Devin,
    Perch,
    Freebuff,
}

impl TranscriptFormat {
    /// Claude-compatible profiles are explicit; unknown ids have no reader.
    pub fn for_harness(harness_id: &str) -> Option<Self> {
        match harness_id {
            "anthropic" | "claude" => Some(Self::ClaudeCode),
            "cursor" => Some(Self::Cursor),
            "codex" => Some(Self::Codex),
            "commandcode" => Some(Self::CommandCode),
            "agy" => Some(Self::Agy),
            "grok" => Some(Self::Grok),
            "muse" => Some(Self::Muse),
            "mcode" => Some(Self::Mcode),
            "opencode" | "opencode2" => Some(Self::OpenCode2),
            "cline" => Some(Self::Cline),
            "devin" => Some(Self::Devin),
            "perch" => Some(Self::Perch),
            "freebuff" => Some(Self::Freebuff),
            _ => None,
        }
    }
}

fn reader(format: TranscriptFormat) -> &'static dyn TranscriptReader {
    use readers::*;
    match format {
        TranscriptFormat::ClaudeCode => &ClaudeCodeAdapter,
        TranscriptFormat::Cursor => &CursorAdapter,
        TranscriptFormat::Codex => &CodexAdapter,
        TranscriptFormat::CommandCode => &CommandCodeAdapter,
        TranscriptFormat::Agy => &AgyAdapter,
        TranscriptFormat::Grok => &GrokAdapter,
        TranscriptFormat::Muse => &MuseAdapter,
        TranscriptFormat::Mcode => &McodeAdapter,
        TranscriptFormat::OpenCode2 => &OpenCode2Adapter,
        TranscriptFormat::Cline => &ClineAdapter,
        TranscriptFormat::Devin => &DevinAdapter,
        TranscriptFormat::Perch => &PerchAdapter,
        TranscriptFormat::Freebuff => &FreebuffAdapter,
    }
}

#[cfg(test)]
// allow-test-in-production: the counter proves the capability gate runs before
// discovery; it has no effect outside the test build.
thread_local! {
    /// Counts discovery calls so a capability gate can be proven to run before
    /// any transcript lookup instead of merely returning `None` afterwards.
    static TRANSCRIPT_LOCATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn locate_transcript(
    format: TranscriptFormat,
    session_id: &str,
    node_path: &str,
) -> Option<PathBuf> {
    #[cfg(test)]
    // allow-test-in-production: records that discovery was reached for the gate
    // regression.
    TRANSCRIPT_LOCATIONS.with(|calls| calls.set(calls.get() + 1));
    reader(format).locate(LocateCtx {
        session_id,
        node_path,
    })
}

#[cfg(test)]
// allow-test-in-production: reads the gate regression's discovery counter.
fn take_transcript_locations() -> usize {
    TRANSCRIPT_LOCATIONS.with(std::cell::Cell::take)
}

fn resolve<'a>(
    format: TranscriptFormat,
    session_id: Option<&'a str>,
    node_path: &str,
) -> Result<(PathBuf, &'a str), UnavailableReason> {
    let session_id = session_id
        .filter(|id| !id.is_empty())
        .ok_or(UnavailableReason::NoSession)?;
    let path = locate_transcript(format, session_id, node_path)
        .filter(|path| path.exists())
        .ok_or(UnavailableReason::NoTranscript)?;
    Ok((path, session_id))
}

pub(crate) fn locate_session_transcript(
    format: TranscriptFormat,
    session_id: &str,
    node_path: &str,
) -> Option<PathBuf> {
    resolve(format, Some(session_id), node_path)
        .ok()
        .map(|(path, _)| path)
}

/// How much of a transcript the wake-up probe reads.
///
/// The launch acknowledgement can be far back in a long session, so this is a
/// bound on one read, not on the evidence: a truncated window falls back to a
/// full read rather than deciding from a partial view.
const WAKEUP_TAIL_BYTES: u64 = 256 * 1024;

/// Read the finished background task a session cannot learn about on its own
/// (issue #2105), through the reader that owns the harness's record shape and
/// runtime layout.
///
/// The wake-up probe needs the raw records, not the parsed tail: the finished
/// background task lives in a `bash_background` acknowledgement the turn parser
/// skips by design.
///
/// A transcript the CLI has not finished flushing is not evidence of a stall,
/// so an unreadable file is "no signal" rather than a fault, and a harness
/// whose reader reports no such gap contributes nothing.
/// Whether the session's latest turn ended in a user interrupt that the
/// harness recorded without sending a completion signal for it.
pub(crate) fn interrupted_turn(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
    pressed_at: std::time::SystemTime,
) -> bool {
    resolve(format, session_id, node_path)
        .is_ok_and(|(path, _)| interrupted_turn_at(format, &path, pressed_at))
}

/// The harness must have written its transcript since the interrupt key was
/// pressed: the interruption is recorded by that write, and without it the
/// tail is just whatever the turn left so far.
fn interrupted_turn_at(
    format: TranscriptFormat,
    path: &Path,
    pressed_at: std::time::SystemTime,
) -> bool {
    let written_since = std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .is_ok_and(|modified| modified >= pressed_at);
    written_since
        && file::tail_lines(path, WAKEUP_TAIL_BYTES)
            .is_some_and(|(lines, _)| reader(format).interrupted_turn(&lines))
}

pub(crate) fn stalled_background_task(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
    now_ms: i64,
) -> Option<String> {
    // The probe runs on every quiet Circuit poll tick, and most readers cannot
    // record a background-task gap at all. Gate on the capability before
    // resolving a path or opening the transcript: a harness that can never
    // answer must not pay for discovery plus a full-history read first.
    if !reader(format).observes_background_tasks() {
        return None;
    }
    let (path, _) = resolve(format, session_id, node_path).ok()?;
    stalled_background_task_at(format, &path, now_ms)
}

fn stalled_background_task_at(
    format: TranscriptFormat,
    path: &Path,
    now_ms: i64,
) -> Option<String> {
    let reader = reader(format);
    let (lines, truncated) = file::tail_lines(path, WAKEUP_TAIL_BYTES)?;
    if truncated {
        // Older unfinished work can veto a positive tail result. Require the
        // complete history before asking the harness to authorize a wake.
        let whole = std::fs::read_to_string(path).ok()?;
        return reader.stalled_background_task(&whole, path, now_ms);
    }
    reader.stalled_background_task(&lines, path, now_ms)
}

fn result(parsed: Result<Parsed, UnavailableReason>, digest: bool) -> TranscriptTail {
    let mut tail = match parsed {
        Ok(parsed) => build_tail(parsed),
        Err(reason) => TranscriptTail::unavailable(reason),
    };
    if digest {
        if let TranscriptTail::Available { turns, .. } = &mut tail {
            turns.clear();
        }
    }
    tail
}

/// Locate and read recent turns, clamping `tail` to the shared limits.
pub fn read_tail(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
    tail: usize,
) -> TranscriptTail {
    result(
        resolve(format, session_id, node_path).and_then(|(path, session_id)| {
            reader(format).read_tail(&path, session_id, effective_tail(tail))
        }),
        false,
    )
}

pub(crate) fn read_naming_dialogue(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
) -> TranscriptTail {
    match resolve(format, session_id, node_path)
        .and_then(|(path, id)| reader(format).naming_dialogue(&path, id))
    {
        Ok(turns) => TranscriptTail::Available {
            turns,
            last_assistant_message: None,
        },
        Err(reason) => TranscriptTail::unavailable(reason),
    }
}

#[cfg(test)]
pub(crate) fn read_naming_from_file(
    path: &Path,
    session_id: &str,
    format: TranscriptFormat,
) -> TranscriptTail {
    match reader(format).naming_dialogue(path, session_id) {
        Ok(turns) => TranscriptTail::Available {
            turns,
            last_assistant_message: None,
        },
        Err(reason) => TranscriptTail::unavailable(reason),
    }
}

/// Read an explicit transcript store through the same reader as production.
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "Preserved public fixture entrypoint")
)]
pub fn read_tail_from_file(path: &Path, tail: usize, format: TranscriptFormat) -> TranscriptTail {
    result(
        reader(format).read_tail(path, "", effective_tail(tail)),
        false,
    )
}

/// Read only the latest assistant text. Digest results never include turns.
pub fn read_last_assistant_message(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
) -> TranscriptTail {
    result(
        resolve(format, session_id, node_path).and_then(|(path, session_id)| {
            reader(format).last_assistant_message(&path, session_id)
        }),
        true,
    )
}

/// Read the digest from an explicit transcript store.
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "Preserved public fixture entrypoint")
)]
pub fn read_last_assistant_message_from_file(
    path: &Path,
    format: TranscriptFormat,
) -> TranscriptTail {
    result(reader(format).last_assistant_message(path, ""), true)
}

pub fn read_run_record(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
) -> Result<TranscriptRunRecord, UnavailableReason> {
    let (path, session_id) = resolve(format, session_id, node_path)?;
    reader(format).run_record(&path, session_id)
}

/// Read a node's [`TranscriptGlance`] through the reader that owns its
/// harness's store. Repeated reads of an unchanged store are answered from a
/// small cache, so a client re-reading the glance of the node it is looking at
/// costs a metadata check rather than a parse.
pub(crate) fn read_glance(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
) -> Result<TranscriptGlance, UnavailableReason> {
    let (path, session_id) = resolve(format, session_id, node_path)?;
    read_glance_at(format, &path, session_id)
}

static GLANCES: StoreCache<(TranscriptFormat, PathBuf, String), TranscriptGlance> =
    StoreCache::new();

fn read_glance_at(
    format: TranscriptFormat,
    path: &Path,
    session_id: &str,
) -> Result<TranscriptGlance, UnavailableReason> {
    let stamp = Stamp::of(path);
    let key = (format, path.to_path_buf(), session_id.to_string());
    if let Some(cached) = GLANCES.get(&key, &stamp) {
        return Ok(cached);
    }
    let reader = reader(format);
    let parsed = reader.recent_window(path, session_id, glance::GLANCE_WINDOW)?;
    if parsed.turns.is_empty() {
        return Err(types::empty_or_shape_changed(parsed.saw_malformed));
    }
    let glance = glance::from_parsed(&parsed, stamp.updated_at_ms(), |call| {
        reader.describe_tool_call(call)
    });
    GLANCES.put(key, stamp, glance.clone());
    Ok(glance)
}

type UplinkKey = (TranscriptFormat, PathBuf, String, usize);
static UPLINKS: StoreCache<UplinkKey, Arc<uplink::Projection>> = StoreCache::new();

pub(crate) fn read_uplink(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
    turns: usize,
    scrub: fn(&mut Turn),
) -> Result<Arc<uplink::Projection>, UnavailableReason> {
    let (path, session_id) = resolve(format, session_id, node_path)?;
    read_uplink_at(format, &path, session_id, turns, scrub)
}

fn read_uplink_at(
    format: TranscriptFormat,
    path: &Path,
    session_id: &str,
    turns: usize,
    scrub: fn(&mut Turn),
) -> Result<Arc<uplink::Projection>, UnavailableReason> {
    let stamp = Stamp::of(path);
    let key = (format, path.to_path_buf(), session_id.to_string(), turns);
    if let Some(cached) = UPLINKS.get(&key, &stamp) {
        return Ok(cached);
    }
    let reader = reader(format);
    let mut parsed = reader.recent_window(path, session_id, uplink::window(turns))?;
    if parsed.turns.is_empty() {
        return Err(types::empty_or_shape_changed(parsed.saw_malformed));
    }
    parsed.turns.iter_mut().for_each(scrub);
    let projection = Arc::new(uplink::project(
        &parsed,
        turns,
        stamp.updated_at_ms(),
        reader.text_follows_tools(),
        |call| reader.describe_tool_call(call),
    ));
    UPLINKS.put(key, stamp, Arc::clone(&projection));
    Ok(projection)
}

/// Circuit reports retain full text and a content-and-position revision.
pub(crate) fn read_assistant_report(
    format: TranscriptFormat,
    session_id: Option<&str>,
    node_path: &str,
) -> Option<AssistantReport> {
    let (path, session_id) = resolve(format, session_id, node_path).ok()?;
    reader(format).assistant_report(&path, session_id)
}

fn assistant_report_from_file(path: &Path, format: TranscriptFormat) -> Option<AssistantReport> {
    reader(format).assistant_report(path, "")
}

fn parse_transcript(
    format: TranscriptFormat,
    lines: impl Iterator<Item = String>,
    keep: usize,
) -> Parsed {
    reader(format).parse(Box::new(lines), keep, types::MAX_TURN_TEXT)
}

#[cfg(test)]
#[path = "mod_tests.rs"]
mod tests;

#[cfg(test)]
mod background_task_tests;

#[cfg(test)]
#[path = "glance_read_tests.rs"]
mod glance_read_tests;
#[cfg(test)]
#[path = "uplink_read_tests.rs"]
mod uplink_read_tests;
