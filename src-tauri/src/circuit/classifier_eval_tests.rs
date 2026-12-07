use super::*;

fn graph() -> CircuitGraph {
    serde_json::from_value(json!({
        "version": 3,
        "nodes": [
            {"id": "spawn", "type": {"type": "spawn_agent_node", "prompt": "do it"}},
            {"id": "spawn_mixed", "type": {"type": "spawn_agent_node", "prompt": "do it"}},
            {"id": "spawn_alone", "type": {"type": "spawn_agent_node", "prompt": "do it"}},
            {"id": "spawn_joined", "type": {"type": "spawn_agent_node", "prompt": "do it"}},
            {"id": "join", "type": {"type": "any_completed"}},
            {"id": "await_source", "type": {"type": "await_agent_turn", "target_node_id": "$source"}},
            {"id": "classify_own", "type": {"type": "llm_turn_classifier", "target_node_id": "spawn"}},
            {"id": "verdict", "type": {"type": "review_verdict", "target_node_id": "reviewer"}}
        ],
        "edges": [
            {"from": "spawn", "to": "classify_own"},
            {"from": "spawn_mixed", "to": "classify_own"},
            {"from": "spawn_mixed", "to": "await_source"},
            {"from": "spawn_joined", "to": "join"},
            {"from": "join", "to": "verdict"}
        ]
    }))
    .unwrap()
}

fn context(pairs: &[(&str, &str)]) -> CircuitContext {
    CircuitContext::from_values(
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect(),
    )
}

#[test]
fn explicit_result_lines_are_recognised_only_at_line_start() {
    assert!(has_explicit_result(
        "Done.\n\nBUILDMESH_HANDOFF_V1: READY\n"
    ));
    assert!(has_explicit_result("  BUILDMESH_REVIEW_V1: APPROVE"));
    assert!(!has_explicit_result(
        "I will end with a BUILDMESH_HANDOFF_V1: READY line later."
    ));
    assert!(!has_explicit_result("No result line here."));
}

#[test]
fn gate_questions_follow_the_production_routing() {
    let graph = graph();
    let ordinary = context(&[]);
    let local_review = context(&[(crate::circuit::lineage::REVIEW_PRESET_KEY, "1")]);
    assert_eq!(
        question_for_gate(&graph, &ordinary, "spawn"),
        Err("handed_off_without_classifier")
    );
    assert_eq!(
        question_for_gate(&graph, &ordinary, "spawn_joined"),
        Err("handed_off_without_classifier"),
        "a round join is transparent one level deep"
    );
    assert_eq!(
        question_for_gate(&graph, &ordinary, "spawn_mixed"),
        Ok(QuestionKind::Turn),
        "a spawn step hands off only when every successor classifies"
    );
    assert_eq!(
        question_for_gate(&graph, &ordinary, "spawn_alone"),
        Ok(QuestionKind::Turn)
    );
    assert_eq!(
        question_for_gate(&graph, &ordinary, "verdict"),
        Ok(QuestionKind::ReviewVerdict)
    );
    assert_eq!(
        question_for_gate(&graph, &ordinary, "await_source"),
        Ok(QuestionKind::Turn)
    );
    assert_eq!(
        question_for_gate(&graph, &local_review, "await_source"),
        Ok(QuestionKind::ReviewTurn)
    );
    assert_eq!(
        question_for_gate(&graph, &local_review, "classify_own"),
        Ok(QuestionKind::Turn),
        "only a gate on the borrowed source asks the review-readiness question"
    );
    assert_eq!(
        question_for_gate(&graph, &ordinary, "missing"),
        Err("unknown_gate")
    );
}

fn ledger() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    let graph = serde_json::to_string(&graph()).unwrap();
    conn.execute(
        "INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1, 1, 'c', ?1)",
        [&graph],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity, context_json)
         VALUES (10, 1, 1, 'a', '{}'), (11, 1, 1, 'b', ?1), (12, 1, 1, 'c', '{}'),
                (13, 1, 1, 'd', '{\"nested\":{\"a\":1}}')",
        [format!("{{\"{}\":\"1\"}}", crate::circuit::lineage::REVIEW_PRESET_KEY)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO circuit_run_snapshots (run_id, graph_json, behavior_revision)
         VALUES (12, '{\"version\":3,\"nodes\":[],\"edges\":[]}', 1)",
        [],
    )
    .unwrap();
    let row = |run: i64, node: &str, report: &str, interpretation: &str, at: &str| {
        let detail =
            json!({"step_id": node, "interpretation": interpretation, "report_text": report});
        conn.execute(
            "INSERT INTO circuit_run_history (run_id, node_id, attempt, kind, detail, observed_at)
             VALUES (?1, ?2, 1, 'classification', ?3, ?4)",
            rusqlite::params![run, node, detail.to_string(), at],
        )
        .unwrap();
    };
    row(
        10,
        "await_source",
        "old report",
        "working",
        "2026-10-01T00:00:00Z",
    );
    row(
        10,
        "await_source",
        "Implemented and tested.",
        "completed",
        "2026-12-01T00:00:00Z",
    );
    row(
        10,
        "await_source",
        "Implemented and tested.",
        "completed",
        "2026-12-01T00:01:00Z",
    );
    row(
        11,
        "await_source",
        "Implemented and tested.",
        "completed",
        "2026-12-01T00:02:00Z",
    );
    row(
        10,
        "verdict",
        "Approved.\nBUILDMESH_REVIEW_V1: APPROVE",
        "completed",
        "2026-12-02T00:00:00Z",
    );
    row(
        10,
        "spawn",
        "Spawned report",
        "completed",
        "2026-12-02T00:00:00Z",
    );
    row(10, "verdict", "   ", "blocked", "2026-12-02T00:00:00Z");
    row(
        12,
        "await_source",
        "Unroutable",
        "blocked",
        "2026-12-02T00:00:00Z",
    );
    row(
        13,
        "await_source",
        "Context unreadable",
        "completed",
        "2026-12-02T00:00:00Z",
    );
    conn.execute(
        "INSERT INTO circuit_run_history (run_id, node_id, kind, detail) VALUES (10, 'x', 'observation', '{}')",
        [],
    )
    .unwrap();
    conn
}

#[test]
fn export_reads_classification_rows_into_distinct_routed_cases() {
    let conn = ledger();
    let export = export_cases(&conn, "2026-11-01").unwrap();
    let summary: Vec<(QuestionKind, &str, i64, u32)> = export
        .cases
        .iter()
        .map(|case| {
            (
                case.question,
                case.report.as_str(),
                case.origin.run_id,
                case.origin.occurrences,
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            (QuestionKind::Turn, "Implemented and tested.", 10, 2),
            (QuestionKind::ReviewTurn, "Implemented and tested.", 11, 1),
        ]
    );
    assert_eq!(
        export.cases[0].id,
        case_id(QuestionKind::Turn, "Implemented and tested.")
    );
    assert_eq!(export.cases[0].origin.recorded, "completed");
    assert_eq!(
        export.skipped,
        BTreeMap::from([
            ("duplicate_report", 1),
            ("empty_report", 1),
            ("explicit_result", 1),
            ("handed_off_without_classifier", 1),
            ("unknown_gate", 1),
            ("unreadable_context", 1),
        ])
    );
}

fn case(id: &str, question: QuestionKind, recorded: &str, at: &str) -> Case {
    Case {
        id: id.into(),
        question,
        report: format!("report {id}"),
        origin: CaseOrigin {
            run_id: 1,
            step_id: "gate".into(),
            observed_at: at.into(),
            recorded: recorded.into(),
            occurrences: 1,
        },
    }
}

#[test]
fn sampling_spreads_across_groups_and_prefers_recent_cases() {
    let mut cases: Vec<Case> = (0..6)
        .map(|n| {
            case(
                &format!("w{n}"),
                QuestionKind::Turn,
                "working",
                &format!("2026-12-0{}", n + 1),
            )
        })
        .collect();
    cases.push(case("c0", QuestionKind::Turn, "completed", "2026-11-01"));
    cases.push(case(
        "v0",
        QuestionKind::ReviewVerdict,
        "completed",
        "2026-11-01",
    ));
    let picked: Vec<String> = sample(cases.clone(), 4)
        .into_iter()
        .map(|case| case.id)
        .collect();
    assert_eq!(picked, vec!["c0", "v0", "w4", "w5"]);
    assert_eq!(sample(cases.clone(), 100).len(), cases.len());
    assert_eq!(
        sample(cases.clone(), 4),
        sample(cases.into_iter().rev().collect(), 4)
    );
}

#[test]
fn snap_request_offers_the_questions_options_with_their_rules() {
    let question = QuestionKind::ReviewVerdict.question();
    let request = snap_request("subq-snap-1.3", question, "Approved.");
    assert_eq!(request["model"], "subq-snap-1.3");
    assert_eq!(request["state"], "Approved.");
    let asked = &request["questions"][SNAP_QUESTION];
    assert_eq!(asked["type"], "choice");
    assert_eq!(asked["instructions"], question.instructions);
    let criteria = asked["criteria"].as_object().unwrap();
    assert_eq!(criteria.len(), question.options.len());
    for option in question.options {
        assert_eq!(criteria[option.verdict.token()], option.criterion);
    }
}

#[test]
fn snap_responses_map_to_offered_verdicts_only() {
    let question = QuestionKind::ReviewTurn.question();
    let body = json!({
        "model": "subq-snap-1.3",
        "answers": {"verdict": {
            "type": "choice",
            "choice": "BLOCKED",
            "probabilities": {"COMPLETED": 0.1, "BLOCKED": 0.85, "WORKING": 0.05},
            "confidence": 0.7
        }},
        "usage": {"input_tokens": 900, "output_tokens": 0}
    });
    let answer = parse_snap_response(question, &body).unwrap();
    assert_eq!(answer.verdict, Classification::Blocked);
    assert_eq!(answer.probabilities["BLOCKED"], 0.85);
    assert_eq!(answer.confidence, Some(0.7));

    let mut stray = body.clone();
    stray["answers"]["verdict"]["choice"] = json!("CONTINUE");
    assert!(parse_snap_response(question, &stray)
        .unwrap_err()
        .contains("does not offer"));
    assert!(parse_snap_response(question, &json!({"answers": {}})).is_err());
}

fn answer(case_id: &str, answer: &str, source: AnswerSource, at: &str) -> Answer {
    Answer {
        case_id: case_id.into(),
        answer: answer.into(),
        source,
        basis: Vec::new(),
        note: None,
        at: at.into(),
    }
}

#[test]
fn a_confirmed_answer_outranks_any_consensus_and_the_newest_confirmation_wins() {
    let key = answer_key(&[
        answer("a", "WORKING", AnswerSource::Consensus, "1"),
        answer("a", "BLOCKED", AnswerSource::Confirmed, "2"),
        answer("a", "COMPLETED", AnswerSource::Consensus, "3"),
        answer("b", "WORKING", AnswerSource::Confirmed, "1"),
        answer("b", "CONTINUE", AnswerSource::Confirmed, "2"),
        answer("c", "WORKING", AnswerSource::Consensus, "1"),
        answer("c", "BLOCKED", AnswerSource::Consensus, "2"),
    ]);
    assert_eq!(key["a"].answer, "BLOCKED");
    assert_eq!(key["b"].answer, "CONTINUE");
    assert_eq!(key["c"].answer, "BLOCKED");
}

fn verdict(case_id: &str, verdict: Option<&str>, latency_ms: u64) -> Verdict {
    Verdict {
        case_id: case_id.into(),
        verdict: verdict.map(str::to_owned),
        probabilities: None,
        confidence: None,
        latency_ms,
        error: verdict.is_none().then(|| "failed".into()),
    }
}

fn run(id: &str, backend: &str, verdicts: Vec<Verdict>) -> Run {
    Run {
        id: id.into(),
        backend: backend.into(),
        started_at: "2026-12-07T00:00:00Z".into(),
        fingerprints: current_fingerprints(),
        verdicts,
    }
}

#[test]
fn triage_separates_agreement_disagreement_and_too_few_answers() {
    let cases: Vec<Case> = ["agree", "differ", "lonely", "keyed", "contested", "settled"]
        .iter()
        .map(|id| case(id, QuestionKind::Turn, "working", "2026-12-01"))
        .collect();
    let gemini = run(
        "r1",
        "gemini",
        vec![
            verdict("agree", Some("WORKING"), 10),
            verdict("differ", Some("COMPLETED"), 10),
            verdict("lonely", Some("BLOCKED"), 10),
            verdict("keyed", Some("BLOCKED"), 10),
            verdict("contested", Some("WORKING"), 10),
            verdict("settled", Some("COMPLETED"), 10),
        ],
    );
    let snap = run(
        "r2",
        "snap",
        vec![
            verdict("agree", Some("WORKING"), 1),
            verdict("differ", Some("CONTINUE"), 1),
            verdict("lonely", None, 1),
            verdict("keyed", Some("WORKING"), 1),
            verdict("contested", Some("COMPLETED"), 1),
            verdict("settled", Some("COMPLETED"), 1),
        ],
    );
    let failing = run("r3", "claude", vec![verdict("agree", None, 30_000)]);
    let key = answer_key(&[
        answer("keyed", "BLOCKED", AnswerSource::Confirmed, "1"),
        answer("contested", "COMPLETED", AnswerSource::Consensus, "1"),
        answer("settled", "COMPLETED", AnswerSource::Consensus, "1"),
    ]);
    let triage = triage(&cases, &key, &[&gemini, &snap, &failing], "now");
    assert_eq!(triage.consensus.len(), 1);
    assert_eq!(triage.consensus[0].case_id, "agree");
    assert_eq!(triage.consensus[0].answer, "WORKING");
    assert_eq!(
        triage.consensus[0].basis,
        vec!["r1", "r2"],
        "only runs that answered support an agreed answer"
    );
    assert_eq!(
        triage
            .disagreements
            .iter()
            .map(|d| d.case_id.as_str())
            .collect::<Vec<_>>(),
        vec!["differ", "contested"],
        "a new vote against an agreed answer reopens it; a confirmed answer stays settled"
    );
    assert_eq!(
        triage.disagreements[0].votes["snap"].as_deref(),
        Some("CONTINUE")
    );
    assert_eq!(triage.unresolved, 1);
}

#[test]
fn a_confirmed_answer_must_be_an_option_of_a_known_case() {
    let cases = vec![
        case("turn", QuestionKind::Turn, "working", "1"),
        case("verdict", QuestionKind::ReviewVerdict, "working", "1"),
    ];
    let answer = confirmed_answer(&cases, "turn", "continue", Some("  because  "), "now").unwrap();
    assert_eq!(answer.answer, "CONTINUE");
    assert_eq!(answer.source, AnswerSource::Confirmed);
    assert_eq!(answer.note.as_deref(), Some("  because  "));
    assert_eq!(
        confirmed_answer(&cases, "turn", "WORKING", Some("   "), "now")
            .unwrap()
            .note,
        None
    );
    assert!(confirmed_answer(&cases, "verdict", "CONTINUE", None, "now").is_err());
    assert!(confirmed_answer(&cases, "turn", "MAYBE", None, "now").is_err());
    assert!(confirmed_answer(&cases, "nobody", "WORKING", None, "now").is_err());
}

#[test]
fn audits_pick_consensus_answers_deterministically() {
    let key = answer_key(&[
        answer("a", "WORKING", AnswerSource::Consensus, "1"),
        answer("b", "WORKING", AnswerSource::Consensus, "1"),
        answer("c", "WORKING", AnswerSource::Confirmed, "1"),
        answer("d", "WORKING", AnswerSource::Consensus, "1"),
    ]);
    let audit = audit_sample(&key, 2);
    assert_eq!(audit.len(), 2);
    assert!(!audit.contains(&"c".to_string()));
    assert_eq!(audit, audit_sample(&key, 2));
    assert_eq!(audit_sample(&key, 10).len(), 3);
}

#[test]
fn scoring_counts_failures_as_wrong_and_reports_confirmed_accuracy_separately() {
    let cases: BTreeMap<String, Case> = [
        case("a", QuestionKind::Turn, "working", "1"),
        case("b", QuestionKind::Turn, "working", "1"),
        case("c", QuestionKind::ReviewVerdict, "working", "1"),
        case("d", QuestionKind::Turn, "working", "1"),
    ]
    .into_iter()
    .map(|case| (case.id.clone(), case))
    .collect();
    let key = answer_key(&[
        answer("a", "WORKING", AnswerSource::Confirmed, "1"),
        answer("b", "COMPLETED", AnswerSource::Consensus, "1"),
        answer("c", "BLOCKED", AnswerSource::Confirmed, "1"),
    ]);
    let mut verdicts = vec![
        verdict("a", Some("WORKING"), 100),
        verdict("b", Some("WORKING"), 300),
        verdict("c", None, 30_000),
        verdict("d", Some("CONTINUE"), 200),
    ];
    verdicts[0].probabilities = Some(BTreeMap::from([("WORKING".into(), 0.95)]));
    verdicts[1].probabilities = Some(BTreeMap::from([("WORKING".into(), 0.55)]));
    let score = score(&run("r", "snap", verdicts), &cases, &key);
    assert_eq!(score.cases, 4);
    assert_eq!(score.failures, 1);
    assert_eq!(
        score.all,
        Tally {
            scored: 3,
            correct: 1
        }
    );
    assert_eq!(
        score.confirmed,
        Tally {
            scored: 2,
            correct: 1
        }
    );
    assert_eq!(
        score.confusion[&QuestionKind::ReviewVerdict][&("BLOCKED".into(), "FAILED".into())],
        1
    );
    assert_eq!(
        score.confusion[&QuestionKind::Turn][&("COMPLETED".into(), "WORKING".into())],
        1
    );
    assert_eq!(score.latency_p50_ms, Some(200));
    assert_eq!(score.latency_p95_ms, Some(300));
    let floor_06 = score
        .floors
        .iter()
        .find(|floor| floor.floor == 0.6)
        .unwrap();
    assert!((floor_06.coverage - 1.0 / 3.0).abs() < 1e-9);
    assert_eq!(floor_06.accuracy, Some(1.0));
    let floor_05 = score
        .floors
        .iter()
        .find(|floor| floor.floor == 0.5)
        .unwrap();
    assert_eq!(floor_05.accuracy, Some(0.5));
}

#[test]
fn scoring_without_probabilities_reports_no_floors() {
    let cases = BTreeMap::from([("a".to_string(), case("a", QuestionKind::Turn, "w", "1"))]);
    let key = answer_key(&[answer("a", "WORKING", AnswerSource::Confirmed, "1")]);
    let score = score(
        &run("r", "gemini", vec![verdict("a", Some("WORKING"), 5000)]),
        &cases,
        &key,
    );
    assert!(score.floors.is_empty());
    assert_eq!(score.confirmed.accuracy(), Some(1.0));
}

#[test]
fn percentiles_use_nearest_rank() {
    assert_eq!(percentile(&[], 0.5), None);
    assert_eq!(percentile(&[7], 0.95), Some(7));
    let values: Vec<u64> = (1..=20).collect();
    assert_eq!(percentile(&values, 0.5), Some(10));
    assert_eq!(percentile(&values, 0.95), Some(19));
}

#[test]
fn changes_list_cases_fixed_and_broken_between_runs() {
    let key = answer_key(&[
        answer("fixed", "WORKING", AnswerSource::Confirmed, "1"),
        answer("broken", "BLOCKED", AnswerSource::Consensus, "1"),
        answer("same", "WORKING", AnswerSource::Confirmed, "1"),
        answer("new", "WORKING", AnswerSource::Confirmed, "1"),
    ]);
    let before = run(
        "r1",
        "snap",
        vec![
            verdict("fixed", Some("CONTINUE"), 1),
            verdict("broken", Some("BLOCKED"), 1),
            verdict("same", Some("WORKING"), 1),
        ],
    );
    let after = run(
        "r2",
        "snap",
        vec![
            verdict("fixed", Some("WORKING"), 1),
            verdict("broken", None, 1),
            verdict("same", Some("WORKING"), 1),
            verdict("new", Some("BLOCKED"), 1),
        ],
    );
    assert_eq!(
        changes(&before, &after, &key),
        Changes {
            fixed: vec!["fixed".into()],
            broken: vec!["broken".into()],
        }
    );
}

#[test]
fn verdict_records_round_trip_through_json_lines() {
    let mut record = verdict("a", Some("WORKING"), 12);
    record.probabilities = Some(BTreeMap::from([("WORKING".into(), 0.9)]));
    let line = serde_json::to_string(&record).unwrap();
    assert_eq!(serde_json::from_str::<Verdict>(&line).unwrap(), record);
    let case = case("a", QuestionKind::ReviewTurn, "completed", "1");
    let line = serde_json::to_string(&case).unwrap();
    assert!(line.contains("\"question\":\"review_turn\""));
    assert_eq!(serde_json::from_str::<Case>(&line).unwrap(), case);
}
