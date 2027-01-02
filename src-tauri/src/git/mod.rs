//! Git access via the `git2` crate.
//!
//! One home for Buildmesh's direct libgit2 usage. Historically each command and
//! service module opened `git2` itself and re-derived the same primitives —
//! "is the repo dirty", ahead/behind vs upstream, the short SHA, the HEAD branch
//! name — with several copies that had already drifted apart (two different
//! dirty-check predicates, two opposite error fallbacks). `primitives` is the
//! single definition those callers now share; the thin `#[command]` adapters
//! stay in `commands/`. See ADR 0007.

pub mod ai_context_runtime;
pub mod branches;
pub mod diff;
pub mod fetch_failure;
pub mod fetch_freshness;
pub mod fetch_gate;
pub mod files;
pub mod health;
pub mod index;
pub mod overlap;
pub mod primitives;
pub mod project;
#[cfg(test)]
mod project_path_tests;
pub mod remote;
pub mod revert;
pub mod review;
pub mod sha;
pub mod state;
pub(crate) mod status_stats;
pub mod sync;
pub mod sync_lock;
pub mod topology;
pub mod tree;
mod trust;
pub mod worktree;
