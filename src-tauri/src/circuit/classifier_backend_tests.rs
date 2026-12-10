use super::*;
use crate::circuit::snap::{Reply, Transport};
use serde_json::{json, Value};
use std::sync::Mutex;

const KEY: &str = "subq-backend-test-key-42";
const REPORT: &str = "PRIVATE REPORT: finished the change and pushed it";

struct OneReply {
    reply: Mutex<Option<Result<Reply, String>>>,
    bodies: Mutex<Vec<Value>>,
}

impl OneReply {
    fn new(reply: Result<Reply, String>) -> Self {
        Self {
            reply: Mutex::new(Some(reply)),
            bodies: Mutex::new(Vec::new()),
        }
    }
}

impl Transport for OneReply {
    fn post(&self, key: &str, body: &Value) -> Result<Reply, String> {
        assert_eq!(key, KEY);
        self.bodies.lock().unwrap().push(body.clone());
        self.reply.lock().unwrap().take().expect("one request")
    }
}

fn answering(choice: &str, probability: f64) -> OneReply {
    OneReply::new(Ok(Reply {
        status: 200,
        body: json!({ "answers": { "verdict": {
            "choice": choice,
            "probabilities": { choice: probability },
        } } })
        .to_string(),
    }))
}

fn snap_prefs(selection: &str, key: Option<&str>) -> AppPreferences {
    AppPreferences {
        circuit_classifier_provider: Some(selection.into()),
        subq_api_key: key.map(str::to_owned),
        ..Default::default()
    }
}

#[test]
fn every_question_classifies_live_through_snap_and_records_the_decision() {
    let prefs = snap_prefs("snap:subq-snap-9", Some(KEY));
    for kind in QuestionKind::ALL {
        let question = kind.question();
        let expected = question.options[question.options.len() - 1].verdict;
        let snap = answering(expected.token(), 0.912);
        let decided = classify_with(
            &prefs,
            7,
            Query {
                kind,
                report: REPORT,
            },
            || Ok(&snap as &dyn Transport),
        )
        .unwrap_or_else(|error| panic!("{kind:?}: {error}"));
        assert_eq!(decided.verdict, expected, "{kind:?}");
        assert_eq!(decided.decision.backend, ClassifierBackendKind::Snap);
        assert_eq!(decided.decision.selection, "snap:subq-snap-9");
        assert_eq!(decided.decision.model.as_deref(), Some("subq-snap-9"));
        assert_eq!(decided.decision.probability_per_mille, Some(912));

        let bodies = snap.bodies.lock().unwrap();
        assert_eq!(bodies.len(), 1);
        assert_eq!(bodies[0]["model"], "subq-snap-9");
        assert_eq!(bodies[0]["state"], REPORT);
        assert_eq!(
            bodies[0]["questions"][crate::circuit::snap::QUESTION]["instructions"],
            question.instructions
        );
    }
}

#[test]
fn bare_snap_uses_the_default_model() {
    let snap = answering("COMPLETED", 0.99);
    let decided = classify_with(
        &snap_prefs("snap", Some(KEY)),
        7,
        Query {
            kind: QuestionKind::Turn,
            report: REPORT,
        },
        || Ok(&snap as &dyn Transport),
    )
    .unwrap();
    assert_eq!(
        decided.decision.model.as_deref(),
        Some(crate::circuit::snap::DEFAULT_MODEL)
    );
    assert_eq!(snap.bodies.lock().unwrap()[0]["model"], "subq-snap-1.3");
}

#[test]
fn a_below_floor_answer_is_a_classifier_failure_never_a_verdict() {
    let snap = answering("COMPLETED", 0.62);
    let error = classify_with(
        &snap_prefs("snap", Some(KEY)),
        7,
        Query {
            kind: QuestionKind::ReviewTurn,
            report: REPORT,
        },
        || Ok(&snap as &dyn Transport),
    )
    .unwrap_err();
    assert!(error.starts_with("snap: "), "{error}");
    assert!(error.contains("below the 0.80 floor"), "{error}");
}

#[test]
fn snap_failures_name_the_selection_but_never_the_key_or_report() {
    let missing = classify_with(
        &snap_prefs("snap", None),
        7,
        Query {
            kind: QuestionKind::Turn,
            report: REPORT,
        },
        || panic!("no transport without a key"),
    );
    assert!(missing.is_err());

    for reply in [
        Ok(Reply {
            status: 503,
            body: format!("echo {KEY} {REPORT}"),
        }),
        Ok(Reply {
            status: 429,
            body: String::new(),
        }),
        Err(format!("timed out sending Bearer {KEY}")),
        Ok(Reply {
            status: 200,
            body: REPORT.into(),
        }),
    ] {
        let snap = OneReply::new(reply);
        let error = classify_with(
            &snap_prefs("snap", Some(KEY)),
            7,
            Query {
                kind: QuestionKind::QuietTurn,
                report: REPORT,
            },
            || Ok(&snap as &dyn Transport),
        )
        .unwrap_err();
        assert!(error.starts_with("snap: "), "{error}");
        assert!(!error.contains(KEY), "{error}");
        assert!(!error.contains("PRIVATE REPORT"), "{error}");
    }
    let missing = missing.unwrap_err();
    assert!(missing.contains("SubQ API key"), "{missing}");
}

#[test]
fn an_invalid_snap_model_is_refused_without_a_request() {
    let error = classify_with(
        &snap_prefs("snap:two words", Some(KEY)),
        7,
        Query {
            kind: QuestionKind::Turn,
            report: REPORT,
        },
        || panic!("an invalid selection never reaches Snap"),
    )
    .unwrap_err();
    assert!(error.starts_with("snap:two words: "), "{error}");
    assert!(validate(&AppPreferences::default(), "snap:two words").is_err());
    assert!(validate(&AppPreferences::default(), "snap").is_ok());
}

#[test]
fn launch_prompts_are_each_questions_one_word_prompt() {
    for kind in QuestionKind::ALL {
        assert_eq!(
            Query {
                kind,
                report: REPORT
            }
            .prompt(),
            kind.question().one_word_prompt(REPORT),
            "{kind:?}"
        );
    }
}
