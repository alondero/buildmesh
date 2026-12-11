use super::classifier_questions::ClassifierQuestion;
use super::evaluator::Classification;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;

pub const SELECTION: &str = "snap";
pub const DEFAULT_MODEL: &str = "subq-snap-1.3";
pub const ENDPOINT: &str = "https://api.subq.ai/v1/systemone";
pub const PROBABILITY_FLOOR: f64 = 0.8;
pub const TIMEOUT: Duration = Duration::from_secs(30);
pub const QUESTION: &str = "verdict";
const MAX_MODEL_CHARS: usize = 64;

pub fn model_of(selection: &str) -> Option<Result<String, String>> {
    if selection == SELECTION {
        return Some(Ok(DEFAULT_MODEL.to_owned()));
    }
    let model = selection.strip_prefix("snap:")?;
    let valid = !model.is_empty()
        && model.chars().count() <= MAX_MODEL_CHARS
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    Some(if valid {
        Ok(model.to_owned())
    } else {
        Err(format!(
            "{selection:?} is not a valid SubQ Snap model: use `snap` or `snap:<model>` with up to {MAX_MODEL_CHARS} letters, digits, dots, dashes or underscores"
        ))
    })
}

pub fn request(model: &str, question: &ClassifierQuestion, report: &str) -> Value {
    let criteria: serde_json::Map<String, Value> = question
        .options
        .iter()
        .map(|option| {
            (
                option.verdict.token().to_owned(),
                Value::String(option.criterion.to_owned()),
            )
        })
        .collect();
    json!({
        "model": model,
        "state": report,
        "questions": {
            QUESTION: {
                "type": "choice",
                "instructions": question.instructions,
                "criteria": criteria,
            }
        }
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct SnapAnswer {
    pub verdict: Classification,
    pub probabilities: BTreeMap<String, f64>,
    pub confidence: Option<f64>,
}

impl SnapAnswer {
    pub fn chosen_probability(&self) -> Option<f64> {
        self.probabilities.get(self.verdict.token()).copied()
    }
}

pub fn parse_response(question: &ClassifierQuestion, body: &Value) -> Result<SnapAnswer, String> {
    let answer = &body["answers"][QUESTION];
    let choice = answer["choice"]
        .as_str()
        .ok_or_else(|| format!("Snap response has no answers.{QUESTION}.choice"))?;
    let verdict = question
        .options
        .iter()
        .map(|option| option.verdict)
        .find(|verdict| verdict.token() == choice)
        .ok_or_else(|| {
            format!(
                "Snap chose {:?}, which this question does not offer",
                choice.chars().take(40).collect::<String>()
            )
        })?;
    let probabilities = answer["probabilities"]
        .as_object()
        .map(|map| {
            map.iter()
                .filter_map(|(option, value)| {
                    value
                        .as_f64()
                        .filter(|p| p.is_finite())
                        .map(|p| (option.clone(), p))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(SnapAnswer {
        verdict,
        probabilities,
        confidence: answer["confidence"].as_f64(),
    })
}

pub fn floored_verdict(answer: &SnapAnswer) -> Result<Classification, String> {
    let token = answer.verdict.token();
    match answer.chosen_probability() {
        Some(probability) if probability >= PROBABILITY_FLOOR => Ok(answer.verdict),
        Some(probability) => Err(format!(
            "Snap answered {token} at probability {probability:.2}, below the {PROBABILITY_FLOOR:.2} floor; no verdict taken"
        )),
        None => Err(format!(
            "Snap answered {token} without a probability for it; no verdict taken"
        )),
    }
}

pub struct Reply {
    pub status: u16,
    pub body: String,
}

pub trait Transport: Sync {
    fn post(&self, key: &str, body: &Value) -> Result<Reply, String>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapError {
    MissingKey,
    Http(u16),
    Transport(String),
    Response(String),
}

impl SnapError {
    pub fn is_retryable(&self) -> bool {
        match self {
            SnapError::Http(status) => *status == 429 || *status >= 500,
            SnapError::Transport(_) => true,
            SnapError::MissingKey | SnapError::Response(_) => false,
        }
    }
}

impl std::fmt::Display for SnapError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SnapError::MissingKey => write!(
                f,
                "no SubQ API key is saved: add one in Settings > Providers > SubQ API key"
            ),
            SnapError::Http(status) => {
                let reason = reqwest::StatusCode::from_u16(*status)
                    .ok()
                    .and_then(|code| code.canonical_reason())
                    .unwrap_or("");
                write!(f, "Snap HTTP {status} {reason}")
            }
            SnapError::Transport(message) => write!(f, "Snap request failed: {message}"),
            SnapError::Response(message) => write!(f, "{message}"),
        }
    }
}

pub fn decide(
    transport: &dyn Transport,
    key: Option<&str>,
    model: &str,
    question: &ClassifierQuestion,
    report: &str,
) -> Result<SnapAnswer, SnapError> {
    let key = key
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .ok_or(SnapError::MissingKey)?;
    let reply = transport
        .post(key, &request(model, question, report))
        .map_err(|error| {
            SnapError::Transport(
                crate::secret_scrubber::SecretScrubber::scrub(&error).replace(key, "[REDACTED]"),
            )
        })?;
    if !(200..300).contains(&reply.status) {
        return Err(SnapError::Http(reply.status));
    }
    let body: Value = serde_json::from_str(&reply.body)
        .map_err(|_| SnapError::Response("Snap response is not JSON".into()))?;
    parse_response(question, &body).map_err(SnapError::Response)
}

pub struct Http {
    client: reqwest::blocking::Client,
}

impl Http {
    pub fn new() -> Result<Self, String> {
        let client = crate::services::http_client::blocking_client_builder()
            .timeout(TIMEOUT)
            .build()
            .map_err(|error| error.to_string())?;
        Ok(Self { client })
    }

    pub fn shared() -> Result<&'static Http, String> {
        static HTTP: once_cell::sync::OnceCell<Http> = once_cell::sync::OnceCell::new();
        HTTP.get_or_try_init(Http::new)
    }
}

impl Transport for Http {
    fn post(&self, key: &str, body: &Value) -> Result<Reply, String> {
        let response = self
            .client
            .post(ENDPOINT)
            .bearer_auth(key)
            .json(body)
            .send()
            .map_err(|error| error.without_url().to_string())?;
        let status = response.status().as_u16();
        let body = response.text().unwrap_or_default();
        Ok(Reply { status, body })
    }
}

#[cfg(test)]
#[path = "snap_tests.rs"]
mod tests;
