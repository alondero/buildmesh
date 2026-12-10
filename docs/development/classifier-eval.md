# Circuit classifier evaluation

Status: current

This contributor guide shows how to measure the Circuit classifier against past
reports from your own ledger. Use it before you change a classifier rule, switch
the classifier's model, or try a different kind of backend. It answers "is this
change better?" with numbers: accuracy against answers a person confirmed,
failures, and latency.

The evaluation runs on your machine against your own data. Nothing it reads or
writes is committed, because reports contain code and pull request text from
the repositories your agents worked in.

## Prerequisites

- A Buildmesh profile with Circuit history: by default the stable profile in
  `%APPDATA%\com.alond.buildmesh` (`buildmesh.db` and `preferences.json`).
- The Rust toolchain from [worktree setup](../agents/development-harness.md#worktree-setup).
- For a launch-configuration backend: the harness CLI installed and signed in,
  exactly as the app needs it.
- For SubQ Snap: an API key from the SubQ console, saved as a user environment
  variable (below).

Run every command from `src-tauri`. The tool is a debug-profile example. Its
evaluation code compiles only into debug and `dev-tools` builds, so a release
build of the example prints how to run it and exits. Release speed would gain
nothing here anyway, since the time goes on classifier calls.

## Save the SubQ key

Set the key in a separate PowerShell window, not through an agent session, so
it never enters a transcript:

```powershell
[Environment]::SetEnvironmentVariable('SUBQ_API_KEY', '<key>', 'User')
```

The tool reads `SUBQ_API_KEY` from its environment and, when the variable is
missing there (a shell started before you set it), from the saved user
environment. It never prints the key. The app itself does not read this
variable: live classification uses the key saved in Settings > Providers >
**SubQ API key** (see the [user guide](../user-guide.md)).

## Workflow

```powershell
cargo run --example classifier_eval -- export
cargo run --example classifier_eval -- backends
cargo run --example classifier_eval -- run --backend launch:<launch configuration id>
cargo run --example classifier_eval -- run --backend snap
cargo run --example classifier_eval -- label
cargo run --example classifier_eval -- report
```

1. **`export`** reads Circuit classification history from the ledger (opened
   read-only) and writes up to 300 distinct reports as cases, each with the
   question its gate asks. Options: `--since 2026-11-01`, `--limit 500`.
   Reports with a line that starts with `BUILDMESH_HANDOFF_V1:` or
   `BUILDMESH_REVIEW_V1:` are left out, because production decides most of
   them without the classifier. This is an approximation: production reads a
   result token only at gates that carry a result contract, and there it also
   accepts the token mid-line. Spawn steps whose every successor is a
   classifier are left out too, because production hands their report on
   unjudged. The export prints how many rows it skipped and why. A re-export
   keeps every case already in the dataset, so earlier answers and runs stay
   comparable.
2. **`backends`** lists saved launch configurations; `*` marks the configured
   Circuit classifier when that setting names a saved configuration. When the
   setting is a bare harness id, such as the default `claude`, nothing is
   marked; `launch:claude` still works as a backend.
3. **`run`** classifies every case with one backend and saves the run.
   `launch:<id>` goes through the production classifier path (same arguments,
   30-second budget and output parser) using a temporary copy of your
   preferences. `snap` or `snap:<model>` asks SubQ Snap (default
   `subq-snap-1.3`) one `choice` question whose options are the verdict words
   and whose descriptions are the rule text. It calls the production Snap
   backend ([`circuit/snap.rs`](../../src-tauri/src/circuit/snap.rs)): the same
   request, response parser and 30-second HTTP client the live classifier
   uses. Two differences remain: the tool retries a rate limit, server error
   or lost request up to four times (production makes one attempt and leaves
   retries to the Circuit worker), and it records every answer without the
   live 0.8 probability floor, so the floor table below can be computed.
   Options: `--concurrency N`,
   `--cases N` for a quick trial on the first N cases. A trial or an
   interrupted run is still a saved run, so it becomes that backend's latest
   run for `label` and `report`. Delete its file from `runs\` after a trial,
   or rerun the backend in full.
4. **`label`** compares the latest run of every backend. Cases on which every
   answering backend agrees join the answer key as *agreed* answers. Cases on
   which they disagree open in a page at `http://127.0.0.1:8765/` for you to
   confirm the right verdict; keys 1–4 choose, and answers save as you go.
   An agreed answer that a later run contradicts opens again for you to
   confirm, so a rule change cannot quietly overturn it; confirmed answers stay
   settled.
   `--audit 20` also offers 20 agreed answers to spot-check, which tells you
   how far agreement can be trusted.
5. **`report`** scores the latest run of every backend (or `--run <id>` ...)
   against the key, prints a Markdown table and saves it under `reports\`.

To test a rule change, edit the rule in
[`src-tauri/src/circuit/classifier_questions.rs`](../../src-tauri/src/circuit/classifier_questions.rs),
then `run` the affected backends again and `report`. Each run records a
fingerprint of every question's rules, and the report says which questions'
rules differ from the previous run of the same backend, which cases it now gets
right ("fixed") and which it now gets wrong ("broken"). Label any new
disagreements first, so the comparison rests on confirmed answers.

## Reading the report

| Column | Meaning |
|---|---|
| Failed | Calls with no verdict: a timeout, a CLI or HTTP error, or output the parser could not read. A failure counts as wrong, because a gate that cannot classify stalls. |
| Accuracy (confirmed) | Agreement with answers a person chose. This is the number to trust. |
| Accuracy (all keyed) | Includes agreed answers. Biased towards the backends that agreed when the key was built. |
| p50 / p95 ms | Latency of calls that returned a verdict, including CLI start-up for launch backends. |
| Probability floor table | Snap only: how many cases keep a verdict, and how accurate those are, if answers below each probability were treated as "could not tell". Production uses a fixed floor of 0.8 on the chosen option's probability ([ADR 0070](../adr/0070-subq-snap-opt-in-circuit-classifier.md)); the 0.8 row shows how often live Snap would decide. |

Mistakes are listed per question as `expected→actual ×count`.

## Data and privacy

All data lives in `%LOCALAPPDATA%\buildmesh\classifier-eval` (override with
`--data-dir` or `BUILDMESH_CLASSIFIER_EVAL_DIR`):

| File | Contents |
|---|---|
| `cases.jsonl` | The exported reports and the question for each |
| `runs\<run>.json` | One run: backend, rule fingerprints, and every verdict with latency, error and probabilities. Saved after each case, so an interrupted run keeps its work. |
| `answers.jsonl` | Append-only answer key: confirmed and agreed answers |
| `reports\<time>.md` | Saved reports |

The labelling page listens on `127.0.0.1` only. The browser's same-origin rule
stops other websites reading the queue, because the server sends no
cross-origin headers. The server also answers only requests whose `Host` is its
own loopback address, which defeats a hostile domain pointed at `127.0.0.1`
(DNS rebinding). It saves an answer only when the request carries the page's
`X-Classifier-Eval` header, which a cross-site form cannot send, and only when
the answer is one of that case's options.

`launch:` backends copy `preferences.json` into a temporary folder with the
same name as the profile folder. The copy therefore resolves API keys from the
same Windows Credential Manager entries as the app, and anything the
preferences loader writes back to the credential store goes to those real
entries.

A `snap` run sends every case's report text to SubQ, and SubQ's own data
retention terms then apply, exactly as the app does when SubQ Snap is the
selected Circuit classifier. Read them before you run Snap over reports from
private repositories. Launch-configuration runs send the same text to that
harness's provider, as the app's classifier already does.

## Limits

- Classification history is dominated by finished turns. In the first export
  (December 2026), 286 of 300 cases were recorded as completed, so the
  evaluation measures whether a backend recognises finished work far better
  than whether it recognises unfinished or blocked work. Check the
  `recorded` mix in `cases.jsonl` after each export.
- Production asks the review-readiness question (`review_turn`) only when the
  agent is awaiting input. A ready or completed turn at those gates is
  settled as complete without a model (`review_turn_is_complete` in
  `services/circuit_worker/turn_classify.rs`). The ledger does not record
  agent status, so exported `review_turn` cases are mostly those settled
  turns: they show how a backend reads the rule, not how production gating
  behaves. Do not change that rule on their evidence alone. A change needs
  awaiting-input reports, especially from publish and fix-round gates.
- Each case is routed with its run's current graph snapshot, not the graph as
  it stood when the report was classified. A run whose graph changed
  mid-run can route an older report to a different question.
- The awaiting-input reviewer question and the quiet-terminal question are
  never exported: the ledger does not record the agent status that selects
  them. Their rules still render through the same definitions.
- An agreed answer can be wrong when every backend shares a mistake. Audit a
  sample with `label --audit N`.
- The tool reads launch configurations through the app's own resolver, so a
  configuration the classifier setting rejects (extra CLI arguments, a WSL
  runtime) is rejected here too.

## Related

- [Circuits](circuits.md): where classification sits in a run.
- [Circuit session observation](circuit-session-observation.md): when a report
  is classified at all.
- [`classifier_eval.rs`](../../src-tauri/src/circuit/classifier_eval.rs): export,
  agreement and scoring rules, with their tests.
