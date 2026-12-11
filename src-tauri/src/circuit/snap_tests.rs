use super::*;
use crate::circuit::classifier_questions::QuestionKind;
use crate::circuit::evaluator::Classification;
use serde_json::{json, Value};
use std::sync::Mutex;

const KEY: &str = "subq-test-key-0123456789";

struct FakeSnap {
    replies: Mutex<Vec<Result<Reply, String>>>,
    requests: Mutex<Vec<(String, Value)>>,
}

impl FakeSnap {
    fn answering(replies: Vec<Result<Reply, String>>) -> Self {
        Self {
            replies: Mutex::new(replies),
            requests: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<(String, Value)> {
        self.requests.lock().unwrap().clone()
    }
}

impl Transport for FakeSnap {
    fn post(&self, key: &str, body: &Value) -> Result<Reply, String> {
        self.requests
            .lock()
            .unwrap()
            .push((key.to_owned(), body.clone()));
        self.replies.lock().unwrap().remove(0)
    }
}

fn chose(choice: &str, probability: f64) -> Result<Reply, String> {
    Ok(Reply {
        status: 200,
        body: json!({
            "answers": {
                "verdict": {
                    "choice": choice,
                    "probabilities": { choice: probability },
                    "confidence": 0.5,
                }
            }
        })
        .to_string(),
    })
}

#[test]
fn a_selection_names_the_default_model_or_a_valid_named_model() {
    assert_eq!(model_of("snap"), Some(Ok(DEFAULT_MODEL.to_owned())));
    assert_eq!(
        model_of("snap:subq-snap-2.0_beta"),
        Some(Ok("subq-snap-2.0_beta".to_owned()))
    );
    for invalid in ["snap:", "snap: ", "snap:two words", "snap:a/b", "snap:a\"b"] {
        assert!(
            matches!(model_of(invalid), Some(Err(_))),
            "{invalid:?} must be refused"
        );
    }
    assert!(matches!(
        model_of(&format!("snap:{}", "m".repeat(65))),
        Some(Err(_))
    ));
    for other in ["claude", "launch/1234", "snapper", "codex:snap", ""] {
        assert_eq!(model_of(other), None, "{other:?} is not a Snap selection");
    }
}

#[test]
fn every_question_is_asked_as_one_choice_over_its_own_options_and_rules() {
    for kind in QuestionKind::ALL {
        let question = kind.question();
        let first = question.options[0].verdict;
        let snap = FakeSnap::answering(vec![chose(first.token(), 0.95)]);
        let answer = decide(&snap, Some(KEY), "subq-snap-1.3", question, "the report").unwrap();
        assert_eq!(answer.verdict, first, "{kind:?}");
        assert_eq!(answer.chosen_probability(), Some(0.95));

        let requests = snap.requests();
        assert_eq!(requests.len(), 1);
        let (key, body) = &requests[0];
        assert_eq!(key, KEY);
        assert_eq!(body["model"], "subq-snap-1.3");
        assert_eq!(body["state"], "the report");
        let asked = &body["questions"][QUESTION];
        assert_eq!(asked["type"], "choice");
        assert_eq!(asked["instructions"], question.instructions);
        let criteria = asked["criteria"].as_object().unwrap();
        assert_eq!(criteria.len(), question.options.len(), "{kind:?}");
        for option in question.options {
            assert_eq!(criteria[option.verdict.token()], option.criterion);
        }
    }
}

#[test]
fn a_response_keeps_every_option_probability_and_the_confidence_field() {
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
    let answer = parse_response(question, &body).unwrap();
    assert_eq!(answer.verdict, Classification::Blocked);
    assert_eq!(answer.probabilities["COMPLETED"], 0.1);
    assert_eq!(answer.chosen_probability(), Some(0.85));
    assert_eq!(answer.confidence, Some(0.7));
}

#[test]
fn an_unoffered_or_malformed_choice_is_not_a_verdict() {
    let question = QuestionKind::ReviewVerdict.question();
    let replies = vec![
        chose("CONTINUE", 0.99),
        Ok(Reply {
            status: 200,
            body: "not json".into(),
        }),
        Ok(Reply {
            status: 200,
            body: json!({ "answers": {} }).to_string(),
        }),
    ];
    let snap = FakeSnap::answering(replies);
    for _ in 0..3 {
        assert!(decide(&snap, Some(KEY), DEFAULT_MODEL, question, "report").is_err());
    }
}

#[test]
fn an_answer_below_the_probability_floor_is_no_verdict() {
    let question = QuestionKind::Turn.question();
    let below = FakeSnap::answering(vec![chose("COMPLETED", 0.79)]);
    let answer = decide(&below, Some(KEY), DEFAULT_MODEL, question, "report").unwrap();
    let error = floored_verdict(&answer).unwrap_err();
    assert!(error.contains("0.79") && error.contains("0.80"), "{error}");

    let at_floor = FakeSnap::answering(vec![chose("COMPLETED", PROBABILITY_FLOOR)]);
    let answer = decide(&at_floor, Some(KEY), DEFAULT_MODEL, question, "report").unwrap();
    assert_eq!(floored_verdict(&answer), Ok(Classification::Completed));

    let unscored = FakeSnap::answering(vec![Ok(Reply {
        status: 200,
        body: json!({ "answers": { "verdict": { "choice": "COMPLETED", "confidence": 0.99 } } })
            .to_string(),
    })]);
    let answer = decide(&unscored, Some(KEY), DEFAULT_MODEL, question, "report").unwrap();
    assert!(
        floored_verdict(&answer).is_err(),
        "the separate confidence field never stands in for the chosen option's probability"
    );
}

#[test]
fn http_and_transport_failures_are_single_attempt_errors_that_name_neither_key_nor_report() {
    let report = "PRIVATE REPORT about repository internals";
    let echo = format!("{{\"error\":\"bad key {KEY} for state {report}\"}}");
    for status in [400, 401, 429, 500, 503] {
        let snap = FakeSnap::answering(vec![Ok(Reply {
            status,
            body: echo.clone(),
        })]);
        let error = decide(
            &snap,
            Some(KEY),
            DEFAULT_MODEL,
            QuestionKind::Turn.question(),
            report,
        )
        .unwrap_err();
        assert_eq!(snap.requests().len(), 1, "one attempt for HTTP {status}");
        assert_eq!(error.is_retryable(), status == 429 || status >= 500);
        let text = error.to_string();
        assert!(text.contains(&status.to_string()), "{text}");
        assert!(
            !text.contains(KEY) && !text.contains("PRIVATE REPORT"),
            "{text}"
        );
    }
    let snap = FakeSnap::answering(vec![Err(format!(
        "operation timed out (Authorization: Bearer {KEY})"
    ))]);
    let error = decide(
        &snap,
        Some(KEY),
        DEFAULT_MODEL,
        QuestionKind::QuietTurn.question(),
        report,
    )
    .unwrap_err();
    assert!(error.is_retryable());
    let text = error.to_string();
    assert!(text.contains("timed out"), "{text}");
    assert!(!text.contains(KEY), "{text}");
}

#[test]
fn a_missing_key_fails_without_calling_snap() {
    for key in [None, Some(""), Some("   ")] {
        let snap = FakeSnap::answering(Vec::new());
        let error = decide(
            &snap,
            key,
            DEFAULT_MODEL,
            QuestionKind::Turn.question(),
            "report",
        )
        .unwrap_err();
        assert!(snap.requests().is_empty());
        assert!(!error.is_retryable());
        assert!(error.to_string().contains("Settings"), "{error}");
    }
}
