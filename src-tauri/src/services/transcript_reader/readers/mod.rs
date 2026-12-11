//! Per-harness `TranscriptAdapter` implementations (issue #1661).
//!
//! One adapter per harness id that has its own transcript format. The
//! catalog in [`super::super::adapter`] holds drop-in `&'static` references;
//! adding harness N means adding one file here and one entry to that
//! catalog — not editing four parallel `match` tables in the reader and
//! three in the attention route.

pub mod agy;
pub mod claude_code;
pub mod cline;
pub mod codex;
pub mod commandcode;
pub mod cursor;
pub mod devin;
pub mod freebuff;
pub mod grok;
pub mod mcode;
pub mod muse;
pub mod opencode;
pub mod opencode2;
pub mod perch;

pub(crate) use agy::AgyAdapter;
pub(crate) use claude_code::ClaudeCodeAdapter;
pub(crate) use cline::ClineAdapter;
pub(crate) use codex::CodexAdapter;
pub(crate) use commandcode::CommandCodeAdapter;
pub(crate) use cursor::CursorAdapter;
pub(crate) use devin::DevinAdapter;
pub(crate) use freebuff::FreebuffAdapter;
pub(crate) use grok::GrokAdapter;
pub(crate) use mcode::McodeAdapter;
pub(crate) use muse::MuseAdapter;
pub(crate) use opencode2::OpenCode2Adapter;
pub(crate) use perch::PerchAdapter;
