use super::classifier_questions::QuestionKind;
use super::evaluator::Classification;
use super::observation::{ClassifierBackendKind, ClassifierDecision};
use super::snap;
use crate::preferences::AppPreferences;

pub(crate) use crate::agent::background::BackgroundLaunch as ClassifierLaunch;

const DEFAULT_SELECTION: &str = "claude";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Query<'a> {
    pub kind: QuestionKind,
    pub report: &'a str,
}

impl Query<'_> {
    pub(crate) fn prompt(&self) -> String {
        use super::evaluator;
        match self.kind {
            QuestionKind::Turn => evaluator::circuit_classify_prompt(self.report),
            QuestionKind::ReviewTurn => evaluator::review_turn_prompt(self.report),
            QuestionKind::ReviewerTurn => evaluator::reviewer_turn_prompt(self.report),
            QuestionKind::QuietTurn => evaluator::quiet_turn_prompt(self.report),
            QuestionKind::ReviewVerdict => evaluator::review_prompt(self.report),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Decided {
    pub verdict: Classification,
    pub decision: ClassifierDecision,
}

pub(crate) fn selection(prefs: &AppPreferences) -> &str {
    prefs
        .circuit_classifier_provider
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(DEFAULT_SELECTION)
}

pub(crate) fn validate(prefs: &AppPreferences, selection: &str) -> Result<(), String> {
    match snap::model_of(selection) {
        Some(model) => model.map(drop),
        None => resolve_launch(prefs, selection).map(drop),
    }
}

fn resolve_launch(
    prefs: &AppPreferences,
    selection: &str,
) -> Result<(ClassifierLaunch, Option<String>), String> {
    let plan =
        crate::preferences::launch_configurations::resolve(prefs, selection, &Default::default())?;
    let model = plan.model.clone();
    Ok((resolve_plan(plan, prefs)?, model))
}

fn resolve_plan(
    plan: crate::preferences::launch_configurations::ResolvedLaunchPlan,
    prefs: &AppPreferences,
) -> Result<ClassifierLaunch, String> {
    crate::agent::background::resolve_plan(plan, prefs)
}

pub(crate) fn classify(
    prefs: &AppPreferences,
    node_id: i64,
    query: Query<'_>,
) -> Result<Decided, String> {
    classify_with(prefs, node_id, query, || {
        snap::Http::shared().map(|http| http as &dyn snap::Transport)
    })
}

pub(crate) fn classify_with<'t>(
    prefs: &AppPreferences,
    node_id: i64,
    query: Query<'_>,
    snap_transport: impl FnOnce() -> Result<&'t dyn snap::Transport, String>,
) -> Result<Decided, String> {
    let selection = selection(prefs);
    let started = std::time::Instant::now();
    let result = match snap::model_of(selection) {
        Some(model) => model.and_then(|model| {
            classify_snap(prefs, node_id, query, &model, snap_transport, started)
        }),
        None => resolve_launch(prefs, selection).and_then(|(launch, model)| {
            let verdict =
                super::evaluator::classify_with_prompt(node_id, &launch, &query.prompt())?;
            Ok((verdict, ClassifierBackendKind::Launch, model, None::<u16>))
        }),
    };
    let (verdict, backend, model, probability_per_mille) =
        result.map_err(|error| format!("{selection}: {error}"))?;
    Ok(Decided {
        verdict,
        decision: ClassifierDecision {
            backend,
            selection: selection.to_owned(),
            model,
            probability_per_mille,
            latency_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        },
    })
}

type Answered = (
    Classification,
    ClassifierBackendKind,
    Option<String>,
    Option<u16>,
);

fn classify_snap<'t>(
    prefs: &AppPreferences,
    node_id: i64,
    query: Query<'_>,
    model: &str,
    transport: impl FnOnce() -> Result<&'t dyn snap::Transport, String>,
    started: std::time::Instant,
) -> Result<Answered, String> {
    let key = prefs
        .subq_api_key
        .as_deref()
        .filter(|key| !key.trim().is_empty())
        .ok_or_else(|| snap::SnapError::MissingKey.to_string())?;
    let answer = snap::decide(
        transport()?,
        Some(key),
        model,
        query.kind.question(),
        query.report,
    )
    .map_err(|error| error.to_string())?;
    let probability = answer.chosen_probability();
    let verdict = snap::floored_verdict(&answer);
    tracing::info!(
        "circuit classifier({node_id}): Snap {model} answered {:?} {} at probability {probability:?} in {} ms ({})",
        query.kind,
        answer.verdict.token(),
        started.elapsed().as_millis(),
        if verdict.is_ok() { "verdict" } else { "below floor, no verdict" },
    );
    Ok((
        verdict?,
        ClassifierBackendKind::Snap,
        Some(model.to_owned()),
        probability.map(|p| (p.clamp(0.0, 1.0) * 1000.0).round() as u16),
    ))
}

#[cfg(test)]
#[path = "classifier_backend_tests.rs"]
mod backend_tests;

#[cfg(test)]
// allow-test-in-production: this classifier suite predates the sibling-test-file rule; the agent-field addition is mechanical and moving the suite is out of scope for this slice.
mod tests {
    use super::*;
    use crate::models::Provider;

    #[test]
    fn claude_classifier_uses_saved_model_and_effort_and_rejects_extra_args() {
        use crate::preferences::launch_configurations::{self, LaunchOverrides};

        let prefs = crate::preferences::AppPreferences::default();
        let model = "claude-sonnet-4-20250514";
        let effort = "low";
        let plan = launch_configurations::capture(
            &prefs,
            "claude",
            &LaunchOverrides {
                model: Some(model.into()),
                effort: Some(effort.into()),
                extra_args: None,
                agent: None,
            },
        )
        .unwrap();
        let launch = resolve_plan(plan, &prefs).unwrap();
        let adapter = Provider::Anthropic.adapter();
        let mut expected = adapter.model_args(model);
        expected.extend(adapter.effort_args(effort));
        assert_eq!(launch.args, expected);

        let plan = launch_configurations::capture(
            &prefs,
            "claude",
            &LaunchOverrides {
                extra_args: Some("--dangerously-skip-permissions".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(matches!(
            resolve_plan(plan, &prefs),
            Err(error) if error.contains("remove extra CLI arguments")
        ));
    }

    #[test]
    fn circuit_classifier_codex_uses_saved_model_and_final_message() {
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join(if cfg!(windows) {
            "classifier.ps1"
        } else {
            "classifier.sh"
        });
        let args_file = directory.path().join("args.txt");
        if cfg!(windows) {
            let content = format!(
                "$inputText = [Console]::In.ReadToEnd()\n\
                 if ($inputText -ne 'classify this report') {{ exit 9 }}\n\
                 if ($env:OPENAI_API_KEY -or $env:OPENAI_BASE_URL) {{ exit 8 }}\n\
                 [IO.File]::WriteAllLines({}, [string[]]$args)\n\
                 $index = [Array]::IndexOf([object[]]$args, '--output-last-message')\n\
                 [IO.File]::WriteAllText($args[$index + 1], 'COMPLETED')\n\
                 [Console]::Out.WriteLine('BLOCKED')\nexit 0\n",
                crate::env::powershell_literal(&args_file.to_string_lossy())
            );
            std::fs::write(&script, content).unwrap();
        } else {
            let content = format!("#!/bin/sh\n[ \"$(cat)\" = 'classify this report' ] || exit 9\n[ -z \"$OPENAI_API_KEY$OPENAI_BASE_URL\" ] || exit 8\nprintf '%s\\n' \"$@\" > '{}'\nwhile [ \"$#\" -gt 0 ]; do\n if [ \"$1\" = '--output-last-message' ]; then shift; printf COMPLETED > \"$1\"; break; fi\n shift\ndone\nprintf BLOCKED\n", args_file.display());
            crate::env::test_helpers::write_executable(&script, content);
        }
        let mut plan = crate::preferences::launch_configurations::capture(
            &crate::preferences::AppPreferences::default(),
            "codex",
            &crate::preferences::launch_configurations::LaunchOverrides {
                model: Some("gpt-6-luna".into()),
                effort: Some("low".into()),
                extra_args: None,
                agent: None,
            },
        )
        .unwrap();
        plan.harness.executable = Some(script);
        let launch = resolve_plan(plan, &crate::preferences::AppPreferences::default()).unwrap();
        let verdict =
            crate::circuit::evaluator::classify_with_prompt(1, &launch, "classify this report")
                .unwrap();
        assert_eq!(
            verdict,
            crate::circuit::evaluator::Classification::Completed
        );
        let args = std::fs::read_to_string(args_file).unwrap();
        let args: Vec<_> = args.lines().collect();
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--model", "gpt-6-luna"]));
        assert!(args.contains(&"model_reasoning_effort=\"low\""));
        assert!(args.contains(&"--ignore-user-config"));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--sandbox", "read-only"]));
        assert_eq!(args.last(), Some(&"-"));
    }
}
