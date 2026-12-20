// Circuit worker review routing tests. Included in the existing tests scope.
#[test]
fn pr_verdict_gate_holds_an_unbound_approval_and_rechecks_when_reopened() {
    use crate::circuit::observation::CircuitObservationBlocker;

    let mut fixture = ResultReadFixture::for_gate("reviewer", "review_classifier");
    std::fs::write(
        &fixture.result,
        "All checks passed.\nBUILDMESH_REVIEW_V1: APPROVE",
    )
    .unwrap();
    let assert_checkout_hold =
        |events: &[CircuitEvent]| {
            assert!(events.iter().any(|event| matches!(
            event,
            CircuitEvent::ObservationDeferred {
                blocker: CircuitObservationBlocker::PrReviewCheckoutUnverified { reason, .. },
                ..
            } if reason.contains("Reviewed commit SHA")
        )), "{events:?}");
        };
    let (events, _, _) = fixture.probe();
    assert_checkout_hold(&events);
    assert_eq!(
        fixture.view.step("review_classifier").unwrap().status,
        StepStatus::Unverified
    );
    let (events, _, _) = fixture.probe();
    assert!(!events.iter().any(|event| matches!(
        event,
        CircuitEvent::ObservationDeferred {
            blocker: CircuitObservationBlocker::PrReviewCheckoutUnverified { .. },
            ..
        }
    )));

    let step = fixture
        .view
        .steps
        .iter_mut()
        .find(|step| step.node_id == "review_classifier")
        .unwrap();
    step.status = StepStatus::Running;
    step.error = None;
    let (events, _, _) = fixture.probe();
    assert_checkout_hold(&events);
}

#[test]
fn provisioned_agy_attention_hooks_do_not_dirty_the_reviewed_checkout() {
    use crate::agent::provider::{AgentProvider, LaunchRuntime};
    use crate::env::test_helpers::{init_repo_with_commit, TestDir};
    use crate::env::ResolvedPath;
    use crate::models::EnvType;

    let checkout = TestDir::new("agy_review_hook_clean_checkout");
    let repo = init_repo_with_commit(checkout.path(), &[("reviewed.txt", "pushed code")]);
    let head = repo.head().unwrap().target().unwrap().to_string();
    let host = checkout.path().to_string_lossy().into_owned();
    let resolved = ResolvedPath {
        host_path: host.clone(),
        spawn_path: host.clone(),
        raw_path: host,
        env_type: EnvType::Windows,
    };
    crate::agent::provider::adapters::agy::AGY
        .provision_attention_hooks(&resolved, &LaunchRuntime::default(), 0)
        .unwrap();
    assert!(checkout.path().join(".agents/hooks.json").is_file());
    github::verify_reviewed_head(checkout.path().to_str().unwrap(), &head, || Ok(head.clone()))
        .expect("Buildmesh's own agy hook file must not mark the reviewer checkout dirty");
}

#[test]
fn pre_existing_managed_harness_hook_file_does_not_fail_pr_review_checkout() {
    use crate::env::test_helpers::{init_repo_with_commit, TestDir};

    let checkout = TestDir::new("legacy_harness_hook_clean_checkout");
    let repo = init_repo_with_commit(checkout.path(), &[("reviewed.txt", "pushed code")]);
    let head = repo.head().unwrap().target().unwrap().to_string();
    let hook = checkout.path().join(".agents/hooks.json");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "{}\n").unwrap();

    github::verify_reviewed_head(checkout.path().to_str().unwrap(), &head, || Ok(head.clone()))
        .expect("a pre-existing Buildmesh hook file must not mark the checkout dirty");

    std::fs::write(checkout.path().join(".agents/notes.json"), "{}\n").unwrap();
    assert!(github::verify_reviewed_head(
        checkout.path().to_str().unwrap(),
        &head,
        || Ok(head.clone())
    )
    .unwrap_err()
    .contains("uncommitted changes"));
}

#[test]
fn tracked_or_staged_managed_harness_files_still_fail_pr_review_checkout() {
    use crate::env::test_helpers::{init_repo_with_commit, TestDir};

    let tracked = TestDir::new("tracked_harness_hook");
    let repo = init_repo_with_commit(
        tracked.path(),
        &[
            ("reviewed.txt", "pushed code"),
            (".agents/hooks.json", "{\"v\":1}\n"),
        ],
    );
    let head = repo.head().unwrap().target().unwrap().to_string();
    std::fs::write(tracked.path().join(".agents/hooks.json"), "{\"v\":2}\n").unwrap();
    assert!(github::verify_reviewed_head(
        tracked.path().to_str().unwrap(),
        &head,
        || Ok(head.clone())
    )
    .unwrap_err()
    .contains("uncommitted changes"));

    let staged = TestDir::new("staged_harness_hook");
    let repo = init_repo_with_commit(staged.path(), &[("reviewed.txt", "pushed code")]);
    let head = repo.head().unwrap().target().unwrap().to_string();
    let hook = staged.path().join(".agents/hooks.json");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "{}\n").unwrap();
    let mut index = repo.index().unwrap();
    index
        .add_path(std::path::Path::new(".agents/hooks.json"))
        .unwrap();
    index.write().unwrap();
    drop(index);
    assert!(github::verify_reviewed_head(
        staged.path().to_str().unwrap(),
        &head,
        || Ok(head.clone())
    )
    .unwrap_err()
    .contains("uncommitted changes"));
}

#[test]
fn pr_review_requires_report_remote_and_clean_checkout_to_agree() {
    use crate::env::test_helpers::{init_repo_with_commit, TestDir};

    let view = report_gate_view();
    let checkout = TestDir::new("pr_review_assigned_checkout");
    let repo = init_repo_with_commit(checkout.path(), &[("reviewed.txt", "pushed code")]);
    let head = repo.head().unwrap().target().unwrap().to_string();
    let other = "0123456789abcdef0123456789abcdef01234567";
    assert_ne!(head, other);
    let check = |report: &str, remote: &str| {
        report_contract::verify_pr_review_report(&view, "review_classifier", report, |sha| {
            github::verify_reviewed_head(checkout.path().to_str().unwrap(), sha, || {
                Ok(remote.into())
            })
        })
    };
    let approval = format!("Reviewed commit: {head}\nChecks passed.\nBUILDMESH_REVIEW_V1: APPROVE");
    let findings =
        format!("Reviewed commit: {head}\nFound a bug.\nBUILDMESH_REVIEW_V1: REQUEST_CHANGES");
    for report in [&approval, &findings] {
        assert_eq!(check(report, &head), Ok(()));
        assert!(check(report, other)
            .unwrap_err()
            .contains("the report reviewed"));
    }
    assert!(check(&approval.replace(&head, other), other)
        .unwrap_err()
        .contains("assigned reviewer worktree is at"));
    for report in [
        "Approved, no findings.",
        "Checks passed.\nBUILDMESH_REVIEW_V1: APPROVE",
        "Reviewed commit: abc123\nChecks passed.\nBUILDMESH_REVIEW_V1: APPROVE",
    ] {
        assert!(check(report, &head).is_err(), "{report}");
    }
    std::fs::write(checkout.path().join("untracked.txt"), "unreviewed work").unwrap();
    for report in [&approval, &findings] {
        assert!(check(report, &head)
            .unwrap_err()
            .contains("uncommitted changes"));
    }
    assert_eq!(
        check(
            "Cannot review a dirty checkout.\nBUILDMESH_REVIEW_V1: BLOCKED",
            &head,
        ),
        Ok(())
    );
}

#[test]
fn built_in_review_handoffs_check_metadata_and_use_current_findings_for_verdict() {
    let assert_unavailable_pr_guidance = |prompt: &str| {
        assert!(prompt.contains(
            "If the assigned worktree is dirty or you cannot safely establish the exact pushed head there, report BLOCKED"
        ));
        assert!(prompt.contains("only if it is unshared and contains no reviewer-authored commits"));
    };
    let assert_verdict_guidance = |prompt: &str| {
        assert!(!prompt.contains("End with the BLOCKED result below"));
        assert!(prompt.contains("REQUEST_CHANGES when the implementer has a concrete next step"));
        assert!(prompt.contains("missing verification the implementer can supply"));
        assert!(prompt.contains("consolidate the fixes and expected cases into one request"));
        assert!(prompt.contains("BLOCKED only when a person must choose"));
        assert!(prompt.contains("no reviewable change at the assigned target"));
        assert!(
            prompt.contains("including when its required revision cannot be safely established")
        );
        assert!(prompt.contains("Inspect the assigned worktree directly"));
        assert!(prompt.contains("APPROVE when you have reviewed the assigned change"));
        assert!(prompt.contains("Choose the verdict from the current round"));
    };
    let mut view = report_gate_view();
    view.context
        .set("pr.url", "https://github.com/example/buildmesh/pull/1");
    view.context
        .set("node.implementer.output", "Fixed the empty input case");
    for role in ["finish", "wrapup_correction", "follow_feedback"] {
        let prompt = report_contract::prompt(&view, role, "Assigned work");
        assert!(
            prompt.contains("compare its title and description"),
            "{role}"
        );
        assert!(prompt.contains("update any stale text"), "{role}");
    }
    let first = report_contract::prompt(&view, "reviewer", "Review this PR");
    let next = report_contract::prompt(&view, "re_review", "Review again");
    for prompt in [&first, &next] {
        assert!(prompt.contains("headRefOid"));
        assert!(prompt.contains("assigned worktree"));
        assert!(prompt.contains("Keep the dedicated reviewer branch checked out"));
        assert!(prompt.contains("Reviewed commit: <full SHA>"));
        assert_unavailable_pr_guidance(prompt);
        assert_verdict_guidance(prompt);
    }
    assert!(next.contains("Fixed the empty input case"));

    view.graph = CircuitGraph::agent_review(None, None, 3);
    view.context.set("source.review_preset", "1");
    for role in ["publish", "feedback"] {
        assert!(
            report_contract::prompt(&view, role, "Assigned work")
                .contains("compare its title and description"),
            "{role}"
        );
    }
    for role in ["reviewer", "re_review"] {
        let prompt = report_contract::prompt(&view, role, "Review the local change");
        assert_verdict_guidance(&prompt);
        assert!(!prompt.contains("headRefOid"));
    }

    view.context.set("source.review_preset", "0");
    view.context.set("review.extended", "1");
    view.context.set("review.source_was_circuit_owned", "1");
    let previous_report = "A finding from the preceding round\n\nBUILDMESH_REVIEW_V1: BLOCKED";
    view.context.set("review.previous_report", previous_report);
    view.context
        .set("source.output", "Fixed the preceding finding");
    let restarted = report_contract::prompt(&view, "reviewer", "Review the continued PR");
    assert!(restarted.contains("headRefOid"));
    assert_unavailable_pr_guidance(&restarted);
    assert!(restarted.contains(previous_report));
    assert!(restarted.contains("Fixed the preceding finding"));
    assert_verdict_guidance(&restarted);
    assert!(report_contract::prompt(&view, "feedback", "Fix findings")
        .contains("compare its title and description"));
    assert!(report_contract::verify_pr_review_report(
        &view,
        "verdict",
        "Checks passed.\nBUILDMESH_REVIEW_V1: APPROVE",
        |_| panic!("missing SHA should be caught before the checkout read"),
    )
    .is_err());
}

#[test]
fn handoff_contracts_reserve_blocked_for_stoppages_only_a_person_can_clear() {
    let assert_narrow_blocked_contract = |prompt: &str, role: &str| {
        assert!(
            prompt.contains("BLOCKED is not a progress status"),
            "{role}"
        );
        assert!(
            prompt.contains("Independent review and approval are later circuit gates"),
            "{role}"
        );
        assert!(
            prompt.contains("no mergeable or reviewable change"),
            "{role}"
        );
        assert!(
            prompt.contains("missing permission or access stops all progress"),
            "{role}"
        );
        assert!(
            prompt.contains("non-obvious product or scope decision"),
            "{role}"
        );
        assert!(
            prompt.contains(
                "implementation, fixes, verification, or delegated/background work is incomplete"
            ),
            "{role}"
        );
        assert!(prompt.contains("because a check failed"), "{role}");
        assert!(prompt.contains("a problem you can fix"), "{role}");
        assert!(prompt.contains("continue that work instead"), "{role}");
    };

    let view = report_gate_view();
    for role in [
        "implementer",
        "finish",
        "wrapup_correction",
        "follow_feedback",
    ] {
        assert_narrow_blocked_contract(
            &report_contract::prompt(&view, role, "Do the assigned phase"),
            role,
        );
    }

    let mut local = report_gate_view();
    local.graph = CircuitGraph::agent_review(None, None, 3);
    local.context.set("source.review_preset", "1");
    for role in ["publish", "feedback"] {
        assert_narrow_blocked_contract(
            &report_contract::prompt(&local, role, "Do the assigned phase"),
            role,
        );
    }
    let publish = report_contract::prompt(&local, "publish", "Publish the finished work");
    assert!(
        publish.contains("continue that work before publishing"),
        "publish must treat unfinished assigned work as continuing work, not a blocked verdict"
    );
}

#[test]
fn structured_review_routes_without_classifier() {
    use crate::circuit::evaluator::Classification;
    let mut view = report_gate_view();
    view.graph = CircuitGraph::agent_review(None, None, 3);
    for (verdict, expected) in [
        ("APPROVE", Classification::Completed),
        ("REQUEST_CHANGES", Classification::Working),
        ("BLOCKED", Classification::Blocked),
    ] {
        let report = format!("Review details and verification.\nBUILDMESH_REVIEW_V1: {verdict}");
        for status in [
            SessionStatus::Ready,
            SessionStatus::Completed,
            SessionStatus::AwaitingInput,
        ] {
            assert_eq!(
                reviewer_readiness(&view, "verdict", status, &report, |_| panic!(
                    "structured final review needs no readiness inference"
                )),
                ReviewerReadiness::Reportable
            );
            assert_eq!(
                classify_gate_report(&view, "verdict", status, &report, |_| panic!(
                    "structured verdict needs no inference"
                )),
                Some(expected)
            );
        }
    }
}

#[test]
fn circuit_issue_handoffs_route_without_classifier_after_dispatch() {
    use crate::circuit::evaluator::Classification;
    let view = report_gate_view();
    for (dispatch, gate) in [
        ("implementer", "implementation_classifier"),
        ("finish", "finish_classifier"),
        ("wrapup_correction", "finish_classifier"),
        ("follow_feedback", "feedback_classifier"),
    ] {
        assert!(
            report_contract::prompt(&view, dispatch, "Do the assigned phase")
                .contains("BUILDMESH_HANDOFF_V1: READY")
        );
        for (value, expected) in [
            ("READY", Classification::Completed),
            ("BLOCKED", Classification::Blocked),
        ] {
            let report =
                format!("Changes and verification for this phase.\nBUILDMESH_HANDOFF_V1: {value}");
            for status in [
                SessionStatus::Ready,
                SessionStatus::Completed,
                SessionStatus::AwaitingInput,
            ] {
                assert_eq!(
                    reviewer_readiness(&view, gate, status, &report, |_| panic!(
                        "explicit phase report needs no readiness inference"
                    )),
                    ReviewerReadiness::Reportable
                );
                assert_eq!(
                    classify_gate_report(&view, gate, status, &report, |_| panic!(
                        "explicit phase report needs no inference"
                    )),
                    Some(expected)
                );
            }
        }
    }
    let report = "Implementation details.\nBUILDMESH_HANDOFF_V1: READY";
    assert_eq!(
        reviewer_readiness(
            &view,
            "implementer",
            SessionStatus::AwaitingInput,
            report,
            |_| panic!("explicit first-turn report needs no readiness inference")
        ),
        ReviewerReadiness::Reportable
    );
    assert_eq!(
        classify_gate_report(
            &view,
            "implementer",
            SessionStatus::Ready,
            report,
            |_| panic!("spawn hands the report to its gate")
        ),
        Some(Classification::Completed)
    );
}

#[test]
fn circuit_agent_lookup_error_does_not_report_a_closed_node() {
    assert!(
        agent_lookup_for_observation::<crate::models::AgentNode>(
            4730,
            Err(rusqlite::Error::InvalidQuery),
        )
        .is_err(),
        "tick and startup must distinguish an unavailable database from an absent node"
    );
    assert!(agent_lookup_for_observation::<crate::models::AgentNode>(
        4730,
        Err(rusqlite::Error::QueryReturnedNoRows),
    )
    .unwrap()
    .is_none());
}

#[test]
fn review_verdict_falls_back_without_classifier_backend() {
    use crate::circuit::evaluator::Classification;
    let mut view = report_gate_view();
    view.graph = CircuitGraph::agent_review(None, None, 3);
    view.context.set("source.review_preset", "1");
    // Absent backend: the classifier yields nothing, so the gate reads
    // the report's explicit verdict instead of parking.
    let absent_backend =
        |_: crate::circuit::classifier::Query<'_>| -> Option<Classification> { None };
    assert_eq!(
        classify_gate_report(
            &view,
            "verdict",
            SessionStatus::Ready,
            "Approved. No remaining findings.",
            absent_backend
        ),
        Some(Classification::Completed)
    );
    assert_eq!(
        classify_gate_report(
            &view,
            "verdict",
            SessionStatus::Completed,
            "Round 3: Approved",
            absent_backend
        ),
        Some(Classification::Completed)
    );
    assert_eq!(
        classify_gate_report(
            &view,
            "verdict",
            SessionStatus::Ready,
            "Changes requested: add regression tests",
            absent_backend
        ),
        Some(Classification::Working)
    );
    assert_eq!(
        classify_gate_report(
            &view,
            "verdict",
            SessionStatus::Ready,
            "Cannot assess this diff: missing access to the base ref.",
            absent_backend
        ),
        Some(Classification::Blocked)
    );
    // A live backend keeps precedence: its verdict stands even when the
    // report text would read differently.
    assert_eq!(
        classify_gate_report(
            &view,
            "verdict",
            SessionStatus::Ready,
            "Approved. No remaining findings.",
            |query| {
                let prompt = query.prompt();
                assert!(prompt.contains("explicitly approves"));
                Some(Classification::Working)
            }
        ),
        Some(Classification::Working)
    );
    // AwaitingInput is not a clean yield: the classifier stays the
    // tie-breaker for permission prompts and questions.
    assert_eq!(
        classify_gate_report(
            &view,
            "verdict",
            SessionStatus::AwaitingInput,
            "Allow tests?",
            |query| {
                let prompt = query.prompt();
                assert!(prompt.contains("explicitly approves"));
                Some(Classification::Blocked)
            }
        ),
        Some(Classification::Blocked)
    );
}

#[test]
fn review_handoff_clean_completion_reconsiders_a_parked_report_after_restart() {
    use crate::circuit::evaluator::Classification;
    let mut view = report_gate_view();
    view.graph = CircuitGraph::agent_review(None, None, 3);
    view.context.set("source.agent_id", "900");
    view.context.set("source.review_preset", "1");
    view.steps[0].node_id = "await_source".into();
    let report = "Final report with remaining tests";
    advance_with_report_evidence(
        &mut view,
        &CircuitEvent::TurnClassified {
            binding: None,
            node_id: "await_source".into(),
            classification: Some(Classification::Working),
            output: Some(report.into()),
        },
    );
    view.context = CircuitContext::from_json(&view.context.to_json().unwrap()).unwrap();
    assert!(!should_classify_report(
        &view,
        "await_source",
        SessionStatus::AwaitingInput,
        report,
        None
    ));
    assert!(should_classify_report(
        &view,
        "await_source",
        SessionStatus::Ready,
        report,
        None
    ));
    assert_eq!(
        classify_gate_report(
            &view,
            "await_source",
            SessionStatus::Ready,
            report,
            |_| panic!("clean turn does not need a classifier")
        ),
        Some(Classification::Completed)
    );
    view.state = RunState::Cancelled;
    assert!(!should_classify_report(
        &view,
        "await_source",
        SessionStatus::Ready,
        report,
        None
    ));
    view.state = RunState::Running;
    view.steps[0].status = StepStatus::Completed;
    assert!(!should_classify_report(
        &view,
        "await_source",
        SessionStatus::Ready,
        report,
        None
    ));
}

#[test]
fn review_handoff_repeats_feedback_until_explicit_approval_for_new_and_saved_presets() {
    use crate::circuit::evaluator::Classification;
    use crate::circuit::stepper::{Capacity, Effect};
    for legacy in [false, true] {
        let mut view = RunView {
            run_id: 85,
            graph: CircuitGraph::agent_review(None, None, 3),
            state: RunState::Pending,
            context: CircuitContext::new(),
            steps: vec![],
        };
        view.context.set("source.agent_id", "3759");
        view.context.set("source.review_preset", "1");
        view.context.set("source.provider", "commandcode");
        view.context.set("review.provider", "agy");
        if legacy {
            view.graph
                .nodes
                .iter_mut()
                .find(|n| n.id == "await_fixes")
                .unwrap()
                .kind = CircuitNodeKind::LlmTurnClassifier {
                target_node_id: Some("$source".into()),
            };
        }
        let capacity = Capacity {
            agent_free_slots: 1,
        };
        let deliver = |view: &mut RunView, node: &str| {
            let dispatched = advance(
                view,
                &CircuitEvent::AgentReady {
                    node_id: node.into(),
                },
            );
            let attempt = view.step(node).unwrap().attempt;
            let delivered = advance(
                view,
                &CircuitEvent::PromptDelivered {
                    node_id: node.into(),
                    attempt,
                },
            );
            (dispatched.effects, delivered.effects)
        };
        advance(&mut view, &CircuitEvent::Triggered);
        advance(&mut view, &CircuitEvent::Tick(capacity));
        let classification = classify_gate_report(
            &view,
            "await_source",
            SessionStatus::Ready,
            "Implementation report",
            |_| None,
        );
        advance_with_report_evidence(
            &mut view,
            &CircuitEvent::TurnClassified {
                binding: None,
                node_id: "await_source".into(),
                classification,
                output: Some("Implementation report".into()),
            },
        );
        advance(&mut view, &CircuitEvent::Tick(capacity));
        let (publish, _) = deliver(&mut view, "publish");
        assert!(publish.iter().any(|e| matches!(e,
            Effect::InjectPty { target_node_id: Some(target), prompt, .. }
                if target == "$source" && prompt.contains("gh pr create"))));
        let published = "Opened https://github.com/example/repo/pull/7.";
        let classification = classify_gate_report(
            &view,
            "await_publish",
            SessionStatus::Ready,
            published,
            |_| None,
        );
        advance_with_report_evidence(
            &mut view,
            &CircuitEvent::TurnClassified {
                binding: None,
                node_id: "await_publish".into(),
                classification,
                output: Some(published.into()),
            },
        );
        let mut scheduled = advance(&mut view, &CircuitEvent::Tick(capacity));
        let reviewer_id = 4001;
        for round in 1..=3 {
            let spawns = scheduled
                .effects
                .iter()
                .filter(
                    |e| matches!(e, Effect::SpawnAgentNode { node_id } if node_id == "reviewer"),
                )
                .count();
            if round == 1 {
                assert_eq!(spawns, 1);
                let (provider, config) = resolve_review_spawn_inputs(
                    &view,
                    "reviewer",
                    None,
                    ExplicitSpawnOverrides::default(),
                    None,
                );
                assert_eq!(provider.as_deref(), Some("agy"));
                assert_eq!(config.model, None);
                view.attach_agent_node("reviewer", reviewer_id);
            } else {
                assert_eq!(spawns, 0, "round {round} re-prompts the open reviewer");
                let (reprompt, _) = deliver(&mut view, "re_review");
                assert!(reprompt.iter().any(|e| matches!(e,
                    Effect::InjectPty { target_node_id: Some(target), .. } if target == "reviewer")));
                assert_eq!(view.resolve_target_agent("re_review"), Some(reviewer_id));
            }
            assert_eq!(view.step("reviewer").unwrap().attempt, 1);
            let report = format!(
                "Round {round}: {}",
                if round == 3 {
                    "Approved"
                } else {
                    "Changes requested: add regression tests"
                }
            );
            if round == 1 {
                crate::circuit::test_support::advance_with_completion_evidence(
                    &mut view,
                    &CircuitEvent::AgentFinished {
                        agent_node_id: reviewer_id,
                        success: true,
                        output: Some(report.clone()),
                    },
                );
            }
            advance(&mut view, &CircuitEvent::Tick(capacity));
            assert_eq!(view.step("verdict").unwrap().attempt, round);
            let classification =
                classify_gate_report(&view, "verdict", SessionStatus::Ready, &report, |_| {
                    Some(if round == 3 {
                        Classification::Completed
                    } else {
                        Classification::Working
                    })
                });
            let mut verdict = advance_with_report_evidence(
                &mut view,
                &CircuitEvent::TurnClassified {
                    binding: None,
                    node_id: "verdict".into(),
                    classification,
                    output: Some(report.clone()),
                },
            );
            if round == 3 {
                verdict
                    .effects
                    .extend(advance(&mut view, &CircuitEvent::Tick(capacity)).effects);
                assert_eq!(
                    view.state,
                    RunState::Running,
                    "the merge request is still to be delivered"
                );
                let (merge, delivered) = deliver(&mut view, "merge");
                verdict.effects.extend(merge);
                verdict.effects.extend(delivered);
                assert_eq!(view.state, RunState::Completed);
                assert!(verdict
                    .effects
                    .iter()
                    .all(|e| !matches!(e, Effect::SpawnAgentNode { .. })));
                assert!(verdict.effects.iter().any(|e| matches!(e,
                    Effect::InjectPty { node_id, target_node_id: Some(target), .. }
                        if node_id == "merge" && target == "$source")));
                break;
            }
            assert_eq!(view.state, RunState::Running);
            let (feedback, delivered) = deliver(&mut view, "feedback");
            assert_eq!(view.resolve_target_agent("feedback"), Some(3759));
            assert!(feedback.iter().any(
                |e| matches!(e, Effect::InjectPty { prompt, .. } if prompt.contains(&report))
            ));
            assert!(feedback
                .iter()
                .chain(&delivered)
                .all(|e| !matches!(e, Effect::CloseAgentNode { .. })));
            // Restart of the durable context between delivery and the next report.
            view.context = CircuitContext::from_json(&view.context.to_json().unwrap()).unwrap();
            advance(&mut view, &CircuitEvent::Tick(capacity));
            let fixes = "Fixes made; some optional tests remain.";
            let classification =
                classify_gate_report(&view, "await_fixes", SessionStatus::Ready, fixes, |_| None);
            scheduled = advance_with_report_evidence(
                &mut view,
                &CircuitEvent::TurnClassified {
                    binding: None,
                    node_id: "await_fixes".into(),
                    classification,
                    output: Some(fixes.into()),
                },
            );
            scheduled
                .effects
                .extend(advance(&mut view, &CircuitEvent::Tick(capacity)).effects);
            assert!(view.steps.iter().all(|s| s.agent_node_id != Some(3759)));
        }
    }
}

#[test]
fn reviewer_prompts_ask_for_the_harness_content_tree_after_the_required_first_line() {
    for graph in [
        CircuitGraph::agent_review(None, None, 3),
        CircuitGraph::issue_driven_autopilot_review("ready-for-agent"),
    ] {
        let mut view = RunView {
            run_id: 1,
            state: RunState::Running,
            graph,
            context: CircuitContext::new(),
            steps: vec![],
        };
        view.context.set("source.review_preset", "1");
        view.context
            .set("pr.url", "https://github.com/example/buildmesh/pull/1");
        for role in ["reviewer", "re_review"] {
            let prompt = report_contract::prompt(&view, role, "Review the change");
            assert!(
                prompt.contains("npm run harness -- review --show"),
                "{role}: {prompt}"
            );
            assert!(
                prompt.contains("Reviewed content tree: <currentContentTree>"),
                "{role}: {prompt}"
            );
            assert!(
                prompt.contains("after any line your report must begin with"),
                "{role}: {prompt}"
            );
        }
    }
}
