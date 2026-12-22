//! Concrete `AgentProvider` adapters — one file per provider.
//!
//! Adding a new provider:
//! 1. Create a new `<name>.rs` module here implementing `AgentProvider`.
//! 2. Expose a `pub static <NAME>: <NameAdapter> = <NameAdapter>;`
//! 3. Add a `Provider::<Name>` variant and the `adapter()` arm in `models/agent.rs`.
//! 4. Add the id to `BUILTIN_HARNESS_IDS` and an `inspector_label` arm.
//!    The ordered recipe is `.claude/skills/add-harness-adapter/SKILL.md`.
//!
//! Note: MiniMax has **no** adapter here. It is Claude Code with a swapped
//! backend, so it runs as a dynamic harness profile whose paired model-provider
//! account supplies `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` at spawn time
//! (see `preferences::resolve_provider_env`, issue #538) — the `anthropic`
//! adapter is the executor for every Claude-compatible endpoint. Kimi Code
//! (wayfinder #908 / #918) IS a native harness adapter here — Kimi Code's
//! CLI handles its own auth via `~/.kimi/config.toml`, so the `kimi` provider
//! account is now self_auth (issue #918). A user wanting to drive Claude Code
//! against the Moonshot Kimi LLM endpoint can still add it as a custom
//! Claude-compatible account (claude_compatible + base_url + api_key).

pub mod agy;
pub mod anthropic;
pub mod claude_cloud;
pub mod cline;
pub mod codex;
pub mod commandcode;
pub mod cursor;
pub mod devin;
pub mod dsh;
pub mod freebuff;
pub mod grok;
mod hook_contract;
#[cfg(test)]
mod hook_test_support;
pub mod kimi;
pub mod mcode;
pub mod muse;
pub mod opencode2;
pub(crate) mod opencode_version;
pub mod perch;
pub mod terminal;

pub use agy::AGY;
pub use anthropic::ANTHROPIC;
pub use claude_cloud::CLAUDE_CLOUD;
pub use cline::CLINE;
pub use codex::CODEX;
pub use commandcode::COMMANDCODE;
pub use cursor::CURSOR;
pub use devin::DEVIN;
pub use dsh::DSH;
pub use freebuff::FREEBUFF;
pub use grok::GROK;
pub use kimi::KIMI;
pub use mcode::MCODE;
pub use muse::MUSE;
pub use opencode2::OPENCODE2;
pub use perch::PERCH;
pub use terminal::TERMINAL;
