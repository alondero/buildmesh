//! Observable git publication prerequisites and correction prompts for Circuit steps.

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WrapupState {
    pub dirty: bool,
    /// Branch pushed with an up-to-date upstream (upstream exists, 0 ahead).
    pub pushed: bool,
    /// The branch currently checked out in the inspected worktree.
    pub branch: Option<String>,
    /// Open PR URL for the branch, if any.
    pub pr_url: Option<String>,
    /// The same PR's number — persisted to the ledger on completion so the
    /// merged-PR auto-close sweep can check it without re-deriving the branch.
    pub pr_number: Option<i64>,
    /// Does the mesh's policy require a PR (`action_on_success != "none"`)?
    pub pr_required: bool,
    /// The node's worktree could not be opened as a git repository — the
    /// dirty/pushed/PR fields are unknowable, and the correction must say so
    /// instead of fabricating "uncommitted changes" (2026-07-17 gh252 run:
    /// a broken worktree produced three invented reasons and sent the agent
    /// chasing state that was never wrong).
    pub repo_error: Option<String>,
}

pub(crate) fn wrapup_reasons(state: &WrapupState) -> Vec<String> {
    let mut reasons = Vec::new();
    if let Some(err) = &state.repo_error {
        // Unopenable repo: the git-state checks below would all be
        // fabrications. Report the one true failure so the agent repairs the
        // worktree the harness is actually looking at.
        reasons.push(err.clone());
    } else {
        if state.dirty {
            reasons.push("the worktree still has uncommitted changes".to_string());
        }
        if !state.pushed {
            reasons.push(
                "the branch has not been pushed to origin (or has unpushed commits)".to_string(),
            );
        }
        if state.pr_required && state.pr_url.is_none() {
            reasons.push("no open pull request exists for the branch".to_string());
        }
    }
    reasons
}

const CORRECTION_TAIL_CHARS: usize = 1_200;

/// The correction prompt written back into the PTY (#485 AC wording),
/// carrying the failure reasons plus the recent terminal tail.
pub(crate) fn correction_prompt(reasons: &[String], recent_output: &str) -> String {
    let tail = if recent_output.len() > CORRECTION_TAIL_CHARS {
        let mut start = recent_output.len() - CORRECTION_TAIL_CHARS;
        while !recent_output.is_char_boundary(start) {
            start += 1;
        }
        &recent_output[start..]
    } else {
        recent_output
    };
    let mut prompt = format!(
        "The automated wrap-up verification failed. Please fix this: {}. \
         Then complete the remaining wrap-up steps (commit, push, PR) and report the result.",
        reasons.join("; ")
    );
    if !tail.trim().is_empty() {
        prompt.push_str("\n\nRecent terminal output at the time of the check:\n");
        prompt.push_str(tail);
    }
    prompt
}

pub(crate) fn observe_wrapup_git_state(node: &crate::models::AgentNode) -> WrapupState {
    // `node_git_path` resolves Worktree and Root Nodes alike (host path +
    // env), so the self-heal below covers both; on a Root Node the sanitize
    // is a no-op (`.git` is a directory, not a gitlink).
    let resolved = crate::env::node_git_path(node);
    let host_path = resolved.host_path.clone();

    // Self-heal before giving up: an MSYS-flavoured git leaves Git-Bash-style
    // `/f/...` paths in the worktree link files that the agent's CLI reads
    // fine but libgit2 reports as NotFound (the 2026-07-17 gh252 incident —
    // the agent had to run `git worktree repair` itself). Sanitize both link
    // sides and retry once, so a format-only mismatch never reaches the
    // repo_error path and never costs a correction attempt. The retry lives
    // in `git::state` so the command layer holds no repository handle.
    let observed = crate::git::state::wrapup_state_at(&host_path, resolved.env_type);

    let (dirty, branch, pushed, repo_error) = match observed.repo_error {
        None => (observed.dirty, observed.branch, observed.pushed, None),
        Some(error) => {
            tracing::warn!(
                "circuit verification({}): could not open repo at {}: {}",
                node.id,
                host_path,
                error
            );
            // Name the exact path the harness inspects — without it the agent
            // has no way to know where the check is looking and starts
            // guessing (renaming branches, recreating worktrees elsewhere).
            let repo_error = format!(
                "the verification could not open the node's worktree at {} as a git repository ({}) — \
                 repair or recreate the worktree at that exact path and do your wrap-up (commit, push, PR) from it",
                host_path, error
            );
            (true, None, false, Some(repo_error))
        }
    };
    WrapupState {
        dirty,
        pushed,
        branch,
        pr_url: None,
        pr_number: None,
        pr_required: false,
        repo_error,
    }
}

#[cfg(test)]
#[path = "verification_tests.rs"]
mod tests;
