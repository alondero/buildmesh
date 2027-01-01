fn file_only_implementer() -> crate::models::AgentNode {
    crate::models::AgentNode {
        id: 900,
        provider: "dsh".into(),
        status: SessionStatus::Ready,
        cli_session_id: Some("dsh-session".into()),
        ..Default::default()
    }
}

fn file_only_candidate(
    view: &RunView,
    agent: &crate::models::AgentNode,
    result: &std::path::Path,
) -> Result<
    Option<(readiness::Candidate, bool)>,
    crate::circuit::observation::CircuitObservationBlocker,
> {
    // No transcript and no native receipt: the ordinary path cannot bind.
    let Err(crate::circuit::observation::CircuitObservationBlocker::ReportUnavailable { .. }) =
        readiness::prepare(
            view,
            "finish_classifier",
            agent,
            Some("100:ready"),
            Ok("input-1".into()),
            Err(crate::services::transcript_reader::report_snapshot::ReportReadError::Unsupported),
        )
    else {
        panic!("a yielded harness without a report adapter has no ordinary report");
    };
    let Some(candidate) = readiness::prepare_result_handoff(
        view,
        "finish_classifier",
        agent,
        Some("100:ready"),
        Ok("input-1".into()),
        result,
        chrono::Utc::now().timestamp_millis(),
    )?
    else {
        return Ok(None);
    };
    candidate.with_result_file(result, view, view.step("finish_classifier").unwrap())
}

#[test]
fn file_only_harness_hands_off_through_its_result_file_and_completes_the_gate() {
    assert!(super::result_handoff::completes_by_result_file_only(
        &file_only_implementer()
    ));
    let directory = tempfile::tempdir().unwrap();
    let result = directory.path().join("finish-attempt1.result.md");
    let report = "Opened the pull request and verified the build.\nBUILDMESH_HANDOFF_V1: READY";
    std::fs::write(&result, report).unwrap();
    let mut view = report_gate_view();
    let agent = file_only_implementer();

    let (candidate, missing) = file_only_candidate(&view, &agent, &result)
        .unwrap()
        .expect("a yielded agent binds its result file");
    assert!(!missing);
    assert_eq!(candidate.status, SessionStatus::Ready);
    assert_eq!(candidate.output, report);
    let binding = candidate.binding.clone();
    assert!(binding.report_revision.starts_with(&format!(
        "{}:result:",
        super::result_handoff::turn_revision(&result)
    )));
    assert_eq!(binding.input_guard.input_stamp, "input-1");
    assert_eq!(
        binding.input_guard.observed_at_ms,
        super::result_handoff::written_at_ms(&result).unwrap()
    );

    // The contract line decides without inference, and the stepper accepts
    // the file-backed binding as current report evidence.
    let classification = classify_gate_report(
        &view,
        "finish_classifier",
        candidate.status,
        &candidate.output,
        |_| panic!("a declared result line needs no classifier"),
    );
    assert_eq!(
        classification,
        Some(crate::circuit::evaluator::Classification::Completed)
    );
    let mut events = Vec::new();
    let mut source = crate::services::circuit_worker::observe_parity_tests::Script::default();
    source.turn = Some(ClassifiedTurn {
        classifier_error: None,
        observation_blocker: None,
        binding: Some(binding),
        agent_node_id: 900,
        classification,
        output: candidate.output,
        continuation: None,
        waiting_for_a_finished_turn: false,
        missing_result: None,
    });
    observe_gates_with(&view, &mut events, &mut source);
    for event in &events {
        advance(&mut view, event);
    }
    let gate = view.step("finish_classifier").unwrap();
    assert_eq!(gate.status, StepStatus::Completed, "{:?}", gate.error);
}

#[test]
fn file_only_handoff_waits_for_a_finished_turn_and_a_valid_result_line() {
    let directory = tempfile::tempdir().unwrap();
    let result = directory.path().join("finish-attempt1.result.md");
    let view = report_gate_view();

    // Still Running: only the watchdog's settled-file recovery may end it.
    let running = crate::models::AgentNode {
        status: SessionStatus::Running,
        ..file_only_implementer()
    };
    assert!(readiness::prepare_result_handoff(
        &view,
        "finish_classifier",
        &running,
        Some("100:ready"),
        Ok("input-1".into()),
        &result,
        0,
    )
    .unwrap()
    .is_none());

    // A finished turn with no file, or with a report that lacks the contract
    // line, takes the bounded reminder path instead of a guessed verdict.
    let agent = file_only_implementer();
    let (_, missing) = file_only_candidate(&view, &agent, &result)
        .unwrap()
        .unwrap();
    assert!(missing, "a missing file is owed");
    std::fs::write(&result, "Done, I think.").unwrap();
    let (_, missing) = file_only_candidate(&view, &agent, &result)
        .unwrap()
        .unwrap();
    assert!(missing, "a report without its result line is still owed");

    // Input ownership still fences the binding.
    std::fs::write(&result, "Done.\nBUILDMESH_HANDOFF_V1: READY").unwrap();
    assert_eq!(
        readiness::prepare_result_handoff(
            &view,
            "finish_classifier",
            &agent,
            Some("100:ready"),
            Err(crate::agent::process::InputUnavailable::Draft),
            &result,
            0,
        )
        .err(),
        Some(crate::circuit::observation::CircuitObservationBlocker::InputDraft)
    );
}

/// A file-only continuation must be judged against the profile the
/// classification read (issue #1482).
///
/// The owed result file is found through the caller's store, so the revision
/// the freshness check compares against must come from that store too. Read
/// from a profile that cannot see the marker, the check finds no revision, and
/// a fresh `Continue` is downgraded to `Working` — the circuit then does not
/// recognise the continuation at all.
#[test]
fn a_file_only_continuation_is_judged_against_the_callers_profile() {
    use crate::circuit::evaluator::Classification;
    use crate::services::circuit_worker::observe_parity_tests::view;
    use crate::services::circuit_worker::turn_classify::{observe_turn, ReviewerReadiness};

    let directory = tempfile::tempdir().unwrap();
    let store = crate::preferences::PreferencesStore::new(directory.path().to_path_buf());
    // A live stand-in, so the freshness observation sees a running agent.
    let agent_id = -721_999;
    crate::agent::process::testing::insert_standin(
        &crate::agent::process::PROCESS_REGISTRY,
        agent_id,
    );
    let view = view(
        CircuitNodeKind::LlmTurnClassifier {
            target_node_id: None,
        },
        RunState::Running,
        StepStatus::Running,
        Some(agent_id),
    );
    let agent = crate::models::AgentNode {
        id: agent_id,
        provider: "dsh".into(),
        status: SessionStatus::Ready,
        cli_session_id: Some("dsh-session".into()),
        ..Default::default()
    };
    // The turn marker the caller's profile holds: the result file the turn
    // owes lives under it.
    crate::circuit::handoff::set_agent_turn_from(
        &store,
        view.run_id,
        agent.id,
        Some(&crate::circuit::handoff::HandoffTurn {
            node_id: "step".into(),
            attempt: 1,
        }),
    );
    let result = crate::circuit::handoff::expected_result_from(&store, view.run_id, agent.id)
        .expect("the marker names the result file the turn owes");
    std::fs::write(&result, "The work is not done yet.\n").unwrap();
    let (candidate, missing) = readiness::prepare_result_handoff(
        &view,
        "step",
        &agent,
        Some("100:ready"),
        Ok("input-1".into()),
        &result,
        chrono::Utc::now().timestamp_millis(),
    )
    .unwrap()
    .expect("a yielded agent binds the result file it owes")
    .with_result_file(&result, &view, view.step("step").unwrap())
    .unwrap()
    .expect("the bound result file is the candidate's report");
    assert!(!missing);

    // The production freshness observation reads the caller's profile, so it
    // finds the revision the candidate is fenced to and the continuation
    // stays fresh.
    let turn = candidate.into_classified_turn(
        &view,
        "step",
        Some(Classification::Continue),
        ReviewerReadiness::Reportable,
        Some("100:ready".into()),
        || observe_turn(Some(&store), view.run_id, &agent, agent_id),
    );
    assert_eq!(
        turn.classification,
        Some(Classification::Continue),
        "a fresh file-only continuation must not be downgraded"
    );
    assert!(
        turn.continuation.is_some(),
        "the continuation must reach the agent"
    );
    crate::agent::process::PROCESS_REGISTRY.kill_session(agent_id);
}

#[test]
fn a_valid_result_file_settles_an_agent_awaiting_input_without_a_transcript() {
    let directory = tempfile::tempdir().unwrap();
    let result = directory.path().join("finish-attempt1.result.md");
    let view = report_gate_view();
    let agent = crate::models::AgentNode {
        status: SessionStatus::AwaitingInput,
        ..file_only_implementer()
    };
    assert!(file_only_candidate(&view, &agent, &result)
        .unwrap()
        .is_none());
    std::fs::write(&result, "Which option do you want?").unwrap();
    assert!(
        file_only_candidate(&view, &agent, &result)
            .unwrap()
            .is_none(),
        "an agent that asked a question has not handed off"
    );
    std::fs::write(&result, "Published.\nBUILDMESH_HANDOFF_V1: READY").unwrap();
    let (candidate, missing) = file_only_candidate(&view, &agent, &result)
        .unwrap()
        .expect("the owed file says the turn is finished");
    assert!(!missing);
    assert_eq!(candidate.status, SessionStatus::Ready);
}

#[test]
fn a_finished_report_is_read_over_a_draft_but_no_prompt_is_sent_over_it() {
    let type_draft = |fixture: &ResultReadFixture| {
        crate::agent::process::PROCESS_REGISTRY
            .write_input(fixture.agent_id, b"half a thought")
            .unwrap();
    };
    let mut finished = ResultReadFixture::new();
    std::fs::write(&finished.result, "Done.\nBUILDMESH_HANDOFF_V1: READY\n").unwrap();
    type_draft(&finished);
    finished.probe();
    assert_eq!(finished.view.steps[1].status, StepStatus::Completed);

    let mut owing = ResultReadFixture::new();
    type_draft(&owing);
    let (events, effects, _) = owing.probe();
    assert!(effects.is_empty(), "{effects:?}");
    assert!(
        matches!(
            events.as_slice(),
            [CircuitEvent::ObservationDeferred {
                blocker: crate::circuit::observation::CircuitObservationBlocker::InputDraft,
                ..
            }]
        ),
        "{events:?}"
    );
}
