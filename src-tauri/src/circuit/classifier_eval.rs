use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::classifier_questions::{ClassifierQuestion, QuestionKind};
use super::context::CircuitContext;
use super::evaluator::Classification;
use super::lineage::RunLineage;
use super::model::{CircuitGraph, CircuitNodeKind};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Case {
    pub id: String,
    pub question: QuestionKind,
    pub report: String,
    pub origin: CaseOrigin,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaseOrigin {
    pub run_id: i64,
    pub step_id: String,
    pub observed_at: String,
    pub recorded: String,
    pub occurrences: u32,
}

pub fn case_id(question: QuestionKind, report: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(question.name());
    hasher.update([0]);
    hasher.update(report);
    hex(&hasher.finalize()[..8])
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn has_explicit_result(report: &str) -> bool {
    report.lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("BUILDMESH_HANDOFF_V1:") || line.starts_with("BUILDMESH_REVIEW_V1:")
    })
}

pub fn question_for_gate(
    graph: &CircuitGraph,
    context: &CircuitContext,
    node_id: &str,
) -> Result<QuestionKind, &'static str> {
    let node = graph.node(node_id).ok_or("unknown_gate")?;
    if graph.spawn_hands_off_report(node_id) {
        return Err("handed_off_without_classifier");
    }
    let borrowed_review_turns =
        || RunLineage::decode(|key| context.get(key)).uses_borrowed_review_turns();
    Ok(match &node.kind {
        CircuitNodeKind::ReviewVerdict { .. } => QuestionKind::ReviewVerdict,
        CircuitNodeKind::AwaitAgentTurn { target_node_id }
        | CircuitNodeKind::LlmTurnClassifier { target_node_id, .. }
            if target_node_id.as_deref() == Some("$source") && borrowed_review_turns() =>
        {
            QuestionKind::ReviewTurn
        }
        _ => QuestionKind::Turn,
    })
}

#[derive(Debug, Default)]
pub struct Export {
    pub cases: Vec<Case>,
    pub skipped: BTreeMap<&'static str, usize>,
}

pub fn export_cases(conn: &Connection, since: &str) -> Result<Export, String> {
    let mut statement = conn
        .prepare(
            "SELECT h.run_id, h.node_id, h.detail, h.observed_at, r.context_json,
                    COALESCE(s.graph_json, c.graph_json)
             FROM circuit_run_history h
             JOIN autopilot_circuit_runs r ON r.id = h.run_id
             LEFT JOIN circuit_run_snapshots s ON s.run_id = h.run_id
             LEFT JOIN autopilot_circuits c ON c.id = r.circuit_id
             WHERE h.kind = 'classification' AND h.observed_at >= ?1
             ORDER BY h.id",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([since], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut export = Export::default();
    let mut index: BTreeMap<String, usize> = BTreeMap::new();
    let mut graphs: BTreeMap<i64, Option<CircuitGraph>> = BTreeMap::new();
    let skip = |export: &mut Export, reason: &'static str| {
        *export.skipped.entry(reason).or_default() += 1;
    };
    for row in rows {
        let (run_id, node_id, detail, observed_at, context_json, graph_json) =
            row.map_err(|error| error.to_string())?;
        let Ok(detail) = serde_json::from_str::<Value>(&detail) else {
            skip(&mut export, "unreadable_detail");
            continue;
        };
        let step_id = node_id
            .or_else(|| detail["step_id"].as_str().map(str::to_owned))
            .unwrap_or_default();
        let report = detail["report_text"].as_str().unwrap_or_default();
        if report.trim().is_empty() {
            skip(&mut export, "empty_report");
            continue;
        }
        if has_explicit_result(report) {
            skip(&mut export, "explicit_result");
            continue;
        }
        let graph = graphs.entry(run_id).or_insert_with(|| {
            graph_json.and_then(|json| serde_json::from_str::<CircuitGraph>(&json).ok())
        });
        let Some(graph) = graph.as_ref() else {
            skip(&mut export, "unreadable_graph");
            continue;
        };
        let Ok(context) = CircuitContext::from_json(&context_json) else {
            skip(&mut export, "unreadable_context");
            continue;
        };
        let question = match question_for_gate(graph, &context, &step_id) {
            Ok(question) => question,
            Err(reason) => {
                skip(&mut export, reason);
                continue;
            }
        };
        let id = case_id(question, report);
        if let Some(&position) = index.get(&id) {
            export.cases[position].origin.occurrences += 1;
            skip(&mut export, "duplicate_report");
            continue;
        }
        index.insert(id.clone(), export.cases.len());
        export.cases.push(Case {
            id,
            question,
            report: report.to_owned(),
            origin: CaseOrigin {
                run_id,
                step_id,
                observed_at,
                recorded: detail["interpretation"]
                    .as_str()
                    .unwrap_or("unknown")
                    .to_owned(),
                occurrences: 1,
            },
        });
    }
    Ok(export)
}

pub fn sample(cases: Vec<Case>, limit: usize) -> Vec<Case> {
    let mut groups: BTreeMap<(QuestionKind, String), Vec<Case>> = BTreeMap::new();
    for case in cases {
        groups
            .entry((case.question, case.origin.recorded.clone()))
            .or_default()
            .push(case);
    }
    for group in groups.values_mut() {
        group.sort_by(|a, b| b.origin.observed_at.cmp(&a.origin.observed_at));
        group.reverse();
    }
    let mut picked = Vec::new();
    while picked.len() < limit && groups.values().any(|group| !group.is_empty()) {
        for group in groups.values_mut() {
            if picked.len() == limit {
                break;
            }
            if let Some(case) = group.pop() {
                picked.push(case);
            }
        }
    }
    picked.sort_by(|a, b| a.id.cmp(&b.id));
    picked
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Verdict {
    pub case_id: String,
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probabilities: Option<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Verdict {
    pub fn classification(&self) -> Option<Classification> {
        self.verdict.as_deref().and_then(Classification::from_token)
    }

    pub fn chosen_probability(&self) -> Option<f64> {
        let verdict = self.verdict.as_deref()?;
        self.probabilities.as_ref()?.get(verdict).copied()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Run {
    pub id: String,
    pub backend: String,
    pub started_at: String,
    pub fingerprints: BTreeMap<String, String>,
    pub verdicts: Vec<Verdict>,
}

pub fn current_fingerprints() -> BTreeMap<String, String> {
    QuestionKind::ALL
        .iter()
        .map(|kind| (kind.name().to_owned(), kind.question().fingerprint()))
        .collect()
}

pub const SNAP_QUESTION: &str = "verdict";

pub fn snap_request(model: &str, question: &ClassifierQuestion, report: &str) -> Value {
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
            SNAP_QUESTION: {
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

pub fn parse_snap_response(
    question: &ClassifierQuestion,
    body: &Value,
) -> Result<SnapAnswer, String> {
    let answer = &body["answers"][SNAP_QUESTION];
    let choice = answer["choice"]
        .as_str()
        .ok_or_else(|| format!("Snap response has no answers.{SNAP_QUESTION}.choice"))?;
    let verdict = question
        .options
        .iter()
        .map(|option| option.verdict)
        .find(|verdict| verdict.token() == choice)
        .ok_or_else(|| format!("Snap chose {choice:?}, which this question does not offer"))?;
    let probabilities = answer["probabilities"]
        .as_object()
        .map(|map| {
            map.iter()
                .filter_map(|(option, value)| value.as_f64().map(|p| (option.clone(), p)))
                .collect()
        })
        .unwrap_or_default();
    Ok(SnapAnswer {
        verdict,
        probabilities,
        confidence: answer["confidence"].as_f64(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerSource {
    Confirmed,
    Consensus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Answer {
    pub case_id: String,
    pub answer: String,
    pub source: AnswerSource,
    #[serde(default)]
    pub basis: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub at: String,
}

pub fn answer_key(entries: &[Answer]) -> BTreeMap<String, Answer> {
    let mut key: BTreeMap<String, Answer> = BTreeMap::new();
    for entry in entries {
        let replace = match key.get(&entry.case_id) {
            None => true,
            Some(current) => {
                current.source == AnswerSource::Consensus || entry.source == AnswerSource::Confirmed
            }
        };
        if replace {
            key.insert(entry.case_id.clone(), entry.clone());
        }
    }
    key
}

#[derive(Debug, Default, PartialEq)]
pub struct Triage {
    pub consensus: Vec<Answer>,
    pub disagreements: Vec<Disagreement>,
    pub unresolved: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Disagreement {
    pub case_id: String,
    pub votes: BTreeMap<String, Option<String>>,
}

pub fn triage(cases: &[Case], key: &BTreeMap<String, Answer>, runs: &[&Run], at: &str) -> Triage {
    let mut triage = Triage::default();
    for case in cases {
        let agreed = match key.get(&case.id) {
            Some(answer) if answer.source == AnswerSource::Confirmed => continue,
            Some(answer) => Some(&answer.answer),
            None => None,
        };
        let ballots: Vec<(&Run, Option<String>)> = runs
            .iter()
            .map(|run| {
                let verdict = run
                    .verdicts
                    .iter()
                    .find(|verdict| verdict.case_id == case.id)
                    .and_then(|verdict| verdict.classification())
                    .map(|classification| classification.token().to_owned());
                (*run, verdict)
            })
            .collect();
        let votes: BTreeMap<String, Option<String>> = ballots
            .iter()
            .map(|(run, verdict)| (run.backend.clone(), verdict.clone()))
            .collect();
        let answered: BTreeSet<&String> = votes.values().flatten().collect();
        let answering = votes.values().filter(|vote| vote.is_some()).count();
        if let Some(agreed) = agreed {
            if answered.iter().any(|vote| *vote != agreed) {
                triage.disagreements.push(Disagreement {
                    case_id: case.id.clone(),
                    votes,
                });
            }
        } else if answered.len() > 1 {
            triage.disagreements.push(Disagreement {
                case_id: case.id.clone(),
                votes,
            });
        } else if answering >= 2 {
            let answer = answered.into_iter().next().cloned().unwrap_or_default();
            triage.consensus.push(Answer {
                case_id: case.id.clone(),
                answer,
                source: AnswerSource::Consensus,
                basis: ballots
                    .iter()
                    .filter(|(_, verdict)| verdict.is_some())
                    .map(|(run, _)| run.id.clone())
                    .collect(),
                note: None,
                at: at.to_owned(),
            });
        } else {
            triage.unresolved += 1;
        }
    }
    triage
}

pub fn confirmed_answer(
    cases: &[Case],
    case_id: &str,
    answer: &str,
    note: Option<&str>,
    at: &str,
) -> Result<Answer, String> {
    let case = cases
        .iter()
        .find(|case| case.id == case_id)
        .ok_or_else(|| format!("no case {case_id:?}"))?;
    let verdict = Classification::from_token(answer)
        .filter(|verdict| {
            case.question
                .question()
                .options
                .iter()
                .any(|option| option.verdict == *verdict)
        })
        .ok_or_else(|| {
            format!(
                "{answer:?} is not an answer to the {} question",
                case.question.name()
            )
        })?;
    Ok(Answer {
        case_id: case_id.to_owned(),
        answer: verdict.token().to_owned(),
        source: AnswerSource::Confirmed,
        basis: Vec::new(),
        note: note
            .filter(|note| !note.trim().is_empty())
            .map(str::to_owned),
        at: at.to_owned(),
    })
}

pub fn audit_sample(key: &BTreeMap<String, Answer>, count: usize) -> Vec<String> {
    let mut consensus: Vec<(String, &String)> = key
        .values()
        .filter(|answer| answer.source == AnswerSource::Consensus)
        .map(|answer| {
            let mut hasher = Sha256::new();
            hasher.update(b"audit");
            hasher.update(&answer.case_id);
            (hex(&hasher.finalize()[..8]), &answer.case_id)
        })
        .collect();
    consensus.sort();
    consensus
        .into_iter()
        .take(count)
        .map(|(_, id)| id.clone())
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Score {
    pub run_id: String,
    pub backend: String,
    pub cases: usize,
    pub failures: usize,
    pub confirmed: Tally,
    pub all: Tally,
    pub confusion: BTreeMap<QuestionKind, BTreeMap<(String, String), usize>>,
    pub latency_p50_ms: Option<u64>,
    pub latency_p95_ms: Option<u64>,
    pub floors: Vec<FloorResult>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Tally {
    pub scored: usize,
    pub correct: usize,
}

impl Tally {
    pub fn accuracy(&self) -> Option<f64> {
        (self.scored > 0).then(|| self.correct as f64 / self.scored as f64)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FloorResult {
    pub floor: f64,
    pub coverage: f64,
    pub accuracy: Option<f64>,
}

pub const FLOORS: [f64; 5] = [0.5, 0.6, 0.7, 0.8, 0.9];

pub fn score(run: &Run, cases: &BTreeMap<String, Case>, key: &BTreeMap<String, Answer>) -> Score {
    let mut result = Score {
        run_id: run.id.clone(),
        backend: run.backend.clone(),
        cases: run.verdicts.len(),
        failures: 0,
        confirmed: Tally::default(),
        all: Tally::default(),
        confusion: BTreeMap::new(),
        latency_p50_ms: None,
        latency_p95_ms: None,
        floors: Vec::new(),
    };
    let mut latencies = Vec::new();
    let mut scored_probabilities: Vec<(Option<f64>, bool)> = Vec::new();
    for verdict in &run.verdicts {
        let actual = verdict
            .classification()
            .map(|classification| classification.token().to_owned());
        if actual.is_none() {
            result.failures += 1;
        } else {
            latencies.push(verdict.latency_ms);
        }
        let (Some(answer), Some(case)) = (key.get(&verdict.case_id), cases.get(&verdict.case_id))
        else {
            continue;
        };
        let correct = actual.as_deref() == Some(answer.answer.as_str());
        for tally in [&mut result.all]
            .into_iter()
            .chain((answer.source == AnswerSource::Confirmed).then_some(&mut result.confirmed))
        {
            tally.scored += 1;
            tally.correct += usize::from(correct);
        }
        *result
            .confusion
            .entry(case.question)
            .or_default()
            .entry((
                answer.answer.clone(),
                actual.unwrap_or_else(|| "FAILED".into()),
            ))
            .or_default() += 1;
        scored_probabilities.push((verdict.chosen_probability(), correct));
    }
    latencies.sort_unstable();
    result.latency_p50_ms = percentile(&latencies, 0.5);
    result.latency_p95_ms = percentile(&latencies, 0.95);
    if !scored_probabilities.is_empty()
        && scored_probabilities
            .iter()
            .any(|(probability, _)| probability.is_some())
    {
        let total = scored_probabilities.len() as f64;
        for floor in FLOORS {
            let kept: Vec<bool> = scored_probabilities
                .iter()
                .filter(|(probability, _)| probability.is_some_and(|p| p >= floor))
                .map(|(_, correct)| *correct)
                .collect();
            result.floors.push(FloorResult {
                floor,
                coverage: kept.len() as f64 / total,
                accuracy: (!kept.is_empty())
                    .then(|| kept.iter().filter(|c| **c).count() as f64 / kept.len() as f64),
            });
        }
    }
    result
}

pub fn percentile(sorted: &[u64], quantile: f64) -> Option<u64> {
    if sorted.is_empty() {
        return None;
    }
    let rank = (quantile * sorted.len() as f64).ceil() as usize;
    Some(sorted[rank.clamp(1, sorted.len()) - 1])
}

#[derive(Debug, Default, PartialEq)]
pub struct Changes {
    pub fixed: Vec<String>,
    pub broken: Vec<String>,
}

pub fn changes(previous: &Run, current: &Run, key: &BTreeMap<String, Answer>) -> Changes {
    let right = |run: &Run, case_id: &str, answer: &str| {
        run.verdicts
            .iter()
            .find(|verdict| verdict.case_id == case_id)
            .and_then(|verdict| verdict.classification())
            .is_some_and(|classification| classification.token() == answer)
    };
    let mut result = Changes::default();
    for (case_id, answer) in key {
        let in_both = [previous, current].iter().all(|run| {
            run.verdicts
                .iter()
                .any(|verdict| &verdict.case_id == case_id)
        });
        if !in_both {
            continue;
        }
        match (
            right(previous, case_id, &answer.answer),
            right(current, case_id, &answer.answer),
        ) {
            (false, true) => result.fixed.push(case_id.clone()),
            (true, false) => result.broken.push(case_id.clone()),
            _ => {}
        }
    }
    result
}

pub struct LaunchBackend {
    launch: super::classifier::ClassifierLaunch,
    pub selection: String,
    pub name: Option<String>,
}

impl LaunchBackend {
    pub fn open(profile_dir: &Path, selection: &str) -> Result<Self, String> {
        let prefs = crate::preferences::PreferencesStore::new(profile_dir.to_path_buf()).load()?;
        let name = prefs
            .spawn_configurations
            .iter()
            .find(|configuration| configuration.id == selection)
            .map(|configuration| configuration.name.clone());
        let plan = crate::preferences::launch_configurations::resolve(
            &prefs,
            selection,
            &Default::default(),
        )?;
        let launch = crate::agent::background::resolve_plan(plan, &prefs)?;
        Ok(Self {
            launch,
            selection: selection.to_owned(),
            name,
        })
    }

    pub fn classify(&self, prompt: &str) -> Result<Classification, String> {
        super::evaluator::classify_with_prompt(0, &self.launch, prompt)
    }
}

#[cfg(test)]
#[path = "classifier_eval_tests.rs"]
mod tests;
