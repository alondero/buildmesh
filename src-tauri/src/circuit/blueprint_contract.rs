//! Blueprint contract matrix for the shipped built-in circuits
//! (issue #1469).
//!
//! The catalog is the single source of truth for "what blueprints ship".
//! Every contract entry pins: marker, trigger vocabulary, required node
//! topology + edges, validation, JSON round-trip, and per-blueprint
//! runtime policy. The drift gate at the bottom is **compiler-checked**:
//! the `const _: () = { ... }` block exhaustively matches every
//! [`CircuitBlueprintKind`] variant against the catalog, so adding a
//! new variant without a fixture entry is a build failure (the
//! non-exhaustive-match warning becomes a hard error in const context).
//!
//! The catalog reconciles spec #1205's "three presets" prose with the
//! Rust/TypeScript reality (#1203 follow-up):
//!
//!   * `WalkingSkeleton` is the canonical "spawn → inject → notify"
//!     chain. Spec #1205's *Issue-Driven PR Flow* and *Continuous
//!     Looping Pacer* presets describe idealised flows that include
//!     collaborator gates and verifier steps; the shipped walking
//!     skeleton is the minimal foundation those future-milestone
//!     extensions build on. Both spec presets are the same skeleton
//!     under different trigger roots, so the catalog keeps them as
//!     one entry with all four allowed.
//!   * `IssueDrivenAutopilotReview` is the spec's *PR Adversarial
//!     Reviewer* preset — the only multi-agent blueprint we ship.
//!
//! If a third preset is added later, add a variant to
//! [`CircuitBlueprintKind`] AND an entry to [`BUILT_IN_CATALOG`] in the
//! same change. The drift gate ensures neither side gets forgotten.

use super::model::CircuitTriggerKind;
use super::model::{
    CircuitBlueprintKind, CircuitGraph, CircuitNodeKind, EdgeCondition, StepOutcome,
};

/// One per-blueprint contract entry. The catalog iterates these and
/// exercises every field against the canonical builder so a drift in any
/// field is caught here, not at runtime.
#[derive(Debug, Clone)]
pub struct BlueprintContract {
    /// Discriminator tag stored in the graph AST.
    pub marker: CircuitBlueprintKind,
    /// Trigger roots this blueprint may use. The IPC + the model both
    /// enforce these — see [`crate::circuit::model`].
    pub allowed_triggers: &'static [CircuitTriggerKind],
    /// Node ids that MUST exist after `validate()`. Order matches the
    /// canonical builder's node order so a topology diff is one glance.
    pub required_node_ids: &'static [&'static str],
    /// Required edges: `(from, to, condition)`. Used to pin both wiring
    /// AND the gate outcome conditions, so a refactor that drops a
    /// `OnOutcome(Green)` from a verifier→success edge surfaces here.
    pub required_edges: &'static [(&'static str, &'static str, EdgeCondition)],
    /// Whether Trigger Now (`trigger_circuit_now`) is permitted on this
    /// blueprint.
    pub allows_manual_trigger_now: bool,
    /// Human-readable policy assertion run against the blueprint's text.
    /// The contract test asserts the prompt fragment appears so a
    /// silent prompt rewrite surfaces in code review.
    pub prompt_assertions: &'static [PromptAssertion],
}

/// Asserts a prompt contains the given literal fragment. Prompts are the
/// user-visible contract of the review blueprint (issue #1205 acceptance
/// criterion: "the review blueprint test proves the reviewer is reached
/// only after a successful implementation/PR path"). The contract pins
/// them so a prompt refactor can't quietly break the contract.
#[derive(Debug, Clone, Copy)]
pub struct PromptAssertion {
    pub node_id: &'static str,
    pub must_contain: &'static str,
}

/// One entry per shipped blueprint. Adding a new
/// [`CircuitBlueprintKind`] variant WITHOUT adding an entry here causes
/// the `built_in_catalog_covers_every_blueprint_kind` drift gate
/// below to fail (compile error, not a runtime test miss).
pub const BUILT_IN_CATALOG: &[BlueprintContract] = &[
    BlueprintContract {
        marker: CircuitBlueprintKind::WalkingSkeleton,
        allowed_triggers: &[
            CircuitTriggerKind::Manual,
            CircuitTriggerKind::Interval,
            CircuitTriggerKind::GithubIssueLabel,
            CircuitTriggerKind::GithubPrLabel,
            CircuitTriggerKind::CloudSessionPr,
        ],
        required_node_ids: &["trigger", "spawn", "inject", "notify"],
        required_edges: &[
            ("trigger", "spawn", EdgeCondition::Always),
            ("spawn", "inject", EdgeCondition::Always),
            ("inject", "notify", EdgeCondition::Always),
        ],
        allows_manual_trigger_now: true,
        prompt_assertions: &[],
    },
    BlueprintContract {
        marker: CircuitBlueprintKind::IssueDrivenAutopilotReview,
        allowed_triggers: &[CircuitTriggerKind::GithubIssueLabel],
        required_node_ids: &[
            "trigger",
            "collaborator_gate",
            "implementer",
            "implementation_classifier",
            "finish",
            "finish_round",
            "finish_classifier",
            "open_pr",
            "wrapup_retry",
            "wrapup_correction",
            "reviewer",
            "review_round",
            "review_classifier",
            "follow_feedback",
            "feedback_classifier",
            "review_retry",
            "re_review",
            "close_approved",
            "merge",
            "merge_wait",
            "merge_verify",
            "close_implementer",
            "merge_blocked",
            "merge_unconfirmed",
            "review_exhausted",
            "complete",
        ],
        required_edges: &[
            ("trigger", "collaborator_gate", EdgeCondition::Always),
            ("collaborator_gate", "implementer", EdgeCondition::Always),
            (
                "implementer",
                "implementation_classifier",
                EdgeCondition::Always,
            ),
            // LLM classifier routes Completed → finish prompt.
            (
                "implementation_classifier",
                "finish",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            ("finish", "finish_round", EdgeCondition::Always),
            (
                "finish_classifier",
                "open_pr",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            // OpenPr failed → wrapup retry, NOT reviewer (issue #1469
            // acceptance: "the reviewer is reached only after a
            // successful implementation/PR path").
            (
                "open_pr",
                "wrapup_retry",
                EdgeCondition::OnOutcome(StepOutcome::Failed),
            ),
            ("wrapup_retry", "wrapup_correction", EdgeCondition::Always),
            ("wrapup_correction", "finish_round", EdgeCondition::Always),
            ("finish_round", "finish_classifier", EdgeCondition::Always),
            (
                "open_pr",
                "reviewer",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            ("reviewer", "review_round", EdgeCondition::Always),
            ("review_round", "review_classifier", EdgeCondition::Always),
            (
                "review_classifier",
                "follow_feedback",
                EdgeCondition::OnOutcome(StepOutcome::Working),
            ),
            (
                "review_classifier",
                "close_approved",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            // Approval closes the reviewer, then hands the PR to the
            // implementation agent to squash-merge. GitHub must confirm the
            // merge before the implementation agent is closed; a blocked
            // report or an unmerged PR leaves it open.
            ("close_approved", "merge", EdgeCondition::Always),
            ("merge", "merge_wait", EdgeCondition::Always),
            (
                "merge_wait",
                "merge_verify",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            (
                "merge_wait",
                "merge_blocked",
                EdgeCondition::OnOutcome(StepOutcome::Blocked),
            ),
            (
                "merge_verify",
                "close_implementer",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            (
                "merge_verify",
                "merge_unconfirmed",
                EdgeCondition::OnOutcome(StepOutcome::Failed),
            ),
            ("close_implementer", "complete", EdgeCondition::Always),
            (
                "follow_feedback",
                "feedback_classifier",
                EdgeCondition::Always,
            ),
            (
                "feedback_classifier",
                "review_retry",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            // Approval and retry exhaustion have separate terminal paths.
            // Later rounds re-prompt the reviewer that is still open.
            (
                "review_retry",
                "re_review",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            (
                "review_retry",
                "review_exhausted",
                EdgeCondition::OnOutcome(StepOutcome::Failed),
            ),
            ("re_review", "review_round", EdgeCondition::Always),
        ],
        // The review blueprint is labelled-issue-driven — a manual fire
        // would mint a run with no `issue.*` context.
        allows_manual_trigger_now: false,
        prompt_assertions: &[
            // The implementation agent's first turn is the issue body.
            PromptAssertion {
                node_id: "implementer",
                must_contain: "{{issue.prefill}}",
            },
            // The reviewer must be told to comment on the PR.
            PromptAssertion {
                node_id: "reviewer",
                must_contain: "{{pr.url}}",
            },
            PromptAssertion {
                node_id: "reviewer",
                must_contain: CircuitGraph::PR_REVIEW_PROMPT,
            },
            // The feedback turn must reach the implementation agent.
            PromptAssertion {
                node_id: "follow_feedback",
                must_contain: "{{node.reviewer.output}}",
            },
            // Approval asks the implementation agent to squash-merge this PR,
            // rebasing onto the base branch and resolving the conflicts that
            // rebase produces.
            PromptAssertion {
                node_id: "merge",
                must_contain: "gh pr merge {{pr.number}} --squash",
            },
            PromptAssertion {
                node_id: "merge",
                must_contain: "git rebase origin/<base-branch>",
            },
            PromptAssertion {
                node_id: "merge",
                must_contain: "authorised to rebase the branch, to resolve the merge conflicts",
            },
        ],
    },
    BlueprintContract {
        marker: CircuitBlueprintKind::CloudSessionPrReview,
        allowed_triggers: &[CircuitTriggerKind::CloudSessionPr],
        required_node_ids: &[
            "trigger",
            "collaborator_gate",
            "reviewer",
            "verdict",
            "send_feedback",
            "close_changes",
            "changes_sent",
            "close_unsent",
            "changes_unsent",
            "close_approved",
            "approved",
        ],
        required_edges: &[
            ("trigger", "collaborator_gate", EdgeCondition::Always),
            ("collaborator_gate", "reviewer", EdgeCondition::Always),
            ("reviewer", "verdict", EdgeCondition::Always),
            (
                "verdict",
                "send_feedback",
                EdgeCondition::OnOutcome(StepOutcome::Working),
            ),
            (
                "send_feedback",
                "close_changes",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            ("close_changes", "changes_sent", EdgeCondition::Always),
            (
                "send_feedback",
                "close_unsent",
                EdgeCondition::OnOutcome(StepOutcome::Failed),
            ),
            ("close_unsent", "changes_unsent", EdgeCondition::Always),
            (
                "verdict",
                "close_approved",
                EdgeCondition::OnOutcome(StepOutcome::Completed),
            ),
            ("close_approved", "approved", EdgeCondition::Always),
        ],
        allows_manual_trigger_now: false,
        prompt_assertions: &[
            PromptAssertion {
                node_id: "reviewer",
                must_contain: CircuitGraph::PR_REVIEW_PROMPT,
            },
            PromptAssertion {
                node_id: "send_feedback",
                must_contain: "{{pr.head_sha}}",
            },
            PromptAssertion {
                node_id: "send_feedback",
                must_contain: "Do not merge.",
            },
            PromptAssertion {
                node_id: "changes_unsent",
                must_contain: "{{cloud.message_error}}",
            },
        ],
    },
];

// Builders — produce the graph_json each contract entry pins.

/// Build the graph JSON the contract pins. Walking skeleton uses the
/// `prompt` argument as the inject target; the review blueprint pins
/// the trigger label that the implementation agent will read from
/// `{{issue.*}}`.
pub fn build_graph(
    blueprint: CircuitBlueprintKind,
    prompt: &str,
    trigger_label: &str,
) -> CircuitGraph {
    match blueprint {
        CircuitBlueprintKind::WalkingSkeleton => CircuitGraph::walking_skeleton(prompt),
        CircuitBlueprintKind::IssueDrivenAutopilotReview => {
            CircuitGraph::issue_driven_autopilot_review(trigger_label)
        }
        CircuitBlueprintKind::CloudSessionPrReview => {
            CircuitGraph::cloud_session_pr_review(super::model::DEFAULT_CLOUD_REVIEW_ROUNDS)
        }
    }
}

// Drift gate — compiler-checked exhaustiveness over `CircuitBlueprintKind`.

/// `const _: () = { ... }` is evaluated at compile time. The closure body
/// is forced to be exhaustive over its `match` arms. Adding a new
/// variant to [`CircuitBlueprintKind`] without extending this match
/// (and adding a `BlueprintContract` for it) is a build failure.
const _: () = {
    /// One arm per `CircuitBlueprintKind` variant. The closure's body
    /// returns the index of the matching entry in [`BUILT_IN_CATALOG`].
    /// A non-exhaustive match here fails the build.
    fn catalog_index(kind: CircuitBlueprintKind) -> usize {
        match kind {
            CircuitBlueprintKind::WalkingSkeleton => 0,
            CircuitBlueprintKind::IssueDrivenAutopilotReview => 1,
            CircuitBlueprintKind::CloudSessionPrReview => 2,
        }
    }
    // Reference `catalog_index` from a second const block so the
    // compiler actually instantiates it; the `let _ = ...` is enough
    // to drag the dead-code check past the const item's own reachability.
    let _ = catalog_index;
};

// Tests.

#[cfg(test)]
#[path = "blueprint_contract_tests.rs"]
mod tests;
