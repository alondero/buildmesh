# 70. SubQ Snap is an opt-in Circuit classifier that never guesses

Status: accepted (2026-12-10)

## Context

Every Circuit gate that needs a model judgement starts a harness command-line
process and waits for one word. In the #3013 evaluation over 300 past reports,
that path (Gemini 4 Hydrogen through the Antigravity CLI, then the configured
classifier) took about 5.2 s at the median and 6.8 s at p95. The built-in
Claude Code default was not measured. SubQ Snap, an HTTP
decision API, answered the same questions in about 0.24 s and 0.40 s, but with
lower accuracy on person-confirmed answers (73.3% against 93.3%). All of its
mistakes called unfinished work finished. At a 0.8 probability floor it kept a
verdict on 96% of cases at 99.7% accuracy. The evidence set is small and
skewed towards finished turns (see `docs/development/classifier-eval.md`,
Limits).

Snap is not a harness: it cannot spawn agents or run reviews. Using it sends
report text, which contains code and pull request text, to a third party.

## Decision

- **Opt-in, in the existing setting.** `circuit_classifier_provider` accepts
  `snap` (model `subq-snap-1.3`) or `snap:<model>`, next to launch
  configurations. Unset still means the built-in Claude Code default, so
  rollback is picking another classifier. Snap is not a provider account or a
  spawn option.
- **Callers ask by question, not by prompt.** The worker asks
  `circuit::classifier` a question kind about a report. A launch backend
  renders the same one-word prompt as before; Snap asks one `choice` question
  built from the same rules in `classifier_questions.rs`. Deterministic
  bypasses run before either backend and are unchanged.
- **A fixed 0.8 floor on the chosen option's probability.** An answer below it,
  or one with no probability for its choice, is "could not tell": it becomes a
  classifier failure and takes the existing bounded-retry path. It never acts
  as a verdict, and there is no fallback to a launch classifier. Snap's
  separate `confidence` field is not used, because the evaluation's floor
  table measured the chosen option.
- **One attempt per classification.** The Circuit worker's bounded classifier
  retry owns repetition, so a Snap call is bounded by the same 30-second
  budget as a launch call. The evaluation example keeps its own retry loop
  around the shared call.
- **The key is stored in the app.** Settings > Providers > SubQ API key keeps
  it in the credential store through `preferences::secrets`, like provider
  account keys: never in `preferences.json` while the store accepts it, and
  dropped from redacted exports.
- **No secret or report in errors.** HTTP failures report only their status;
  transport errors pass through the secret scrubber. Each Snap decision is
  recorded in the classification history with its backend, model, chosen
  probability and latency, never the key.
- **One implementation.** `circuit::snap` is production code; the
  `classifier_eval` example calls it, so a `--backend snap` measurement is a
  measurement of the live path.

## Consequences

- Users can trade accuracy on ambiguous reports for much lower classifier
  latency, and an unsure answer costs a retry instead of a wrong decision.
- Gates that Snap is unsure about may exhaust the five-failure budget and park
  as Unverified more often than with a launch classifier.
- The default classifier stays the launch path until awaiting-input,
  reviewer-turn and quiet-turn evidence justifies a change.

## Links

- Issue #3070, evaluation in #3013
- [Circuit classifier evaluation](../development/classifier-eval.md)
- [Credentials](../development/providers.md#credentials-windows-credential-manager)
