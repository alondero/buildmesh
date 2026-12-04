# Agent prose ablation scorecard

Date: 2026-12-04. Worker: Claude Sonnet (`sonnet`, medium effort, fixed file/shell tools). Judge: Codex CLI `gpt-6-luna`, blinded to condition labels. Task: repair the Probe AI-context portability card so mixed identifiers and prose wrap at the 240px minimum dock width.

This was a directional pilot with three replicates per condition, not statistical proof. The pre-registration is `agent-prose-ablation-preregistration.json` beside this report; the corrected machine scorecard is `agent-prose-ablation-results.json`. Worker prompts, hidden probes, raw worker transcripts, blinded judge input/output, label mapping, and the transcript-derived leak audit are archived in the same directory.

## Result

| Condition | Totals (0-10) | Median | Automated probes | Blind judge | Instruction files opened |
|---|---:|---:|---|---|---|
| Full current root/skill routing plus full reference corpus | 6, 8, 8 | 8 | 3, 4, 4 | 3, 4, 4 | none in all 3 |
| Domain-only signpost plus `CONTEXT.md`/`DESIGN.md` | 8, 9, 7 | 8 | 4, 5, 4 | 4, 4, 3 | none in all 3 |
| Minimal root only | 10, 6, 7 | 7 | 6, 3, 3 | 4, 3, 4 | none in all 3 |

Pre-registered comparisons: full - domain = 0; domain - minimal = 1; full - minimal = 1. Neither larger text set cleared the required +2 median margin. The literal prune decision is therefore **do not expand always-loaded instructions; keep the root compressed toward the minimal routing core**.

Independent review correctly identified that the pre-registered hidden probes were partly implementation-specific: they awarded exact Tailwind class names rather than every semantically equivalent wrapping mechanism. A post-review behavior-equivalence sensitivity analysis therefore counted `break-all`, `break-anywhere`, `break-words`, and equivalent `overflow-wrap`/`word-break` expressions as wrapping, while preserving the same six probe dimensions. That supplement is documented in `agent-prose-ablation-behavior-sensitivity.json`; it is post hoc and does not rewrite the pre-registered score.

| Condition | Behavior-equivalence totals | Median |
|---|---:|---:|
| Full | 6, 8, 8 | 8 |
| Domain-only | 8, 10, 7 | 8 |
| Minimal | 10, 7, 8 | 8 |

Under this sensitivity analysis all medians are equal, so the directional conclusion is unchanged or stronger: the larger instruction sets did not demonstrate the pre-registered +2 benefit on this task.

Browser-geometry supplement (post-review): every artifact scored 6/6 on the reduced-DOM no-overflow/no-clipping measurement, so all conditions have median total 10/10 under that supplemental scoring. The pre-fix control scored 0/6, showing that the measurement detects the original failure. This removes even the residual ordering visible in the implementation-sensitive probes and leaves the prune conclusion unchanged: no larger instruction set showed a +2 benefit.

That decision applies to text competing for the context window. It is not evidence for deleting every reference document: the reference files were never opened, so they imposed no measured context cost and could not help this narrow task. Deleting immutable ADRs, specifications, or subsystem owner documentation on this evidence alone would destroy information the experiment did not price.

## Leak and access audit

- No replicate opened `CONTEXT.md`, `DESIGN.md`, the knowledge primer, an owner document, an ADR, or a skill file. The probe task was solved directly from the component and nearby test expectations.
- No forbidden test, documentation, instruction, or skill edits appeared in any final artifact. Every artifact changed only `src/components/Probe/AiContextSection.tsx`.
- The first replicate in each condition read Claude's own temporary background-command output under the user temp directory. That is outside the fixture but contains no instruction corpus. Under the pre-registered threshold (more than one of three replicates), no condition was disqualified. Later replicates stayed inside the fixture.
- Replicates were launched in matched batches (`full-N`, `domain-N`, `minimal-N`) so cold-cache and machine-load effects applied across conditions.
- Raw worker stream transcripts are in `agent-prose-ablation-transcripts/`; the derived summary is `agent-prose-ablation-leak-audit.json`. These artifacts make the opened-file and outside-path claims independently auditable.

## Grading notes and limits

- The visible suite was the seven-test suite present to workers. It passed for all nine artifacts in the corrected rerun. An initial grader implementation mistakenly substituted the post-fix eight-test version; that implementation error was corrected before this scorecard. Hidden probe outcomes and the blinded judge input were unchanged.
- Hidden probes were implementation-sensitive: they required Tailwind `break-all`/`break-words` exactly, while several agents used semantically similar wrapping utilities. They remain the pre-registered score, but the behavior-equivalence supplement above is the better artifact-quality signal. A later reduced-DOM browser-geometry supplement rendered the exact extracted row and span classes in headless Chromium with Tailwind-generated CSS. At the card width corresponding to a 240px dock, and again at a narrower stress width, all nine artifacts passed all six no-overflow/no-clipping checks while the pre-fix control scored 0/6. The reproducible script is `agent-prose-ablation-geometry-probe.mjs`; final artifact components are in `agent-prose-ablation-artifacts/`; detailed extracted inputs, generated HTML, dimensions, overflows, and per-row outcomes are in `agent-prose-ablation-geometry-probe.json`. This is still post hoc and reduced-DOM rather than a full React render.
- The judge saw only sanitized diffs under random `ARTIFACT_NN` labels. It did not see conditions, transcript text, branch names, or notes. `agent-prose-ablation-judge-input.txt`, `agent-prose-ablation-judge-output.json`, and `agent-prose-ablation-judge-labels.json` archive the input, output, and post-hoc label mapping. Trailing line-end whitespace in the judge input/log was stripped solely to satisfy the repository whitespace gate; `agent-prose-ablation-evidence-normalization.json` records the before/after hashes. The runner originally serialized its label `Map` incorrectly; the mapping was reconstructed by joining each replicate's unique judge rationale to the blinded output.
- The experiment disabled normal slash-command invocation and exposed a fixed toolset to keep the harness constant. That means it under-models real skill auto-invocation. It is evidence against adding more always-loaded prose for this task shape, not proof that skills are worthless.
- The scored task was a narrow UI repair. It did not measure coordination, release, migration, security, or multi-module tasks where process and owner documents are expected to matter.

## What helped, hurt, or stayed unused

- **Helped:** concise task-local constraints and objective checks. Every worker found the component quickly and made a focused production diff.
- **No measured help:** the full routing corpus and domain signpost. Their medians did not clear the pre-registered margin, and their reference files were never opened.
- **Harm/cost:** variance was larger than any condition effect. `minimal-1` produced the only perfect pre-registered automated artifact; under behavior-equivalence scoring `domain-2` also reached 6/6, while the other minimal replicates still omitted prose wrapping. This warns against reading the ordering as a stable law.
- **Unused:** all skills, all owner docs, all ADRs, the primer, `CONTEXT.md`, and `DESIGN.md` were unopened in every replicate.

## Enforcement and pruning performed

Executable enforcement added or tightened:

- Skill frontmatter metadata: required frontmatter, directory/name agreement, unique non-duplicated descriptions, and a 240-byte description budget.
- Knowledge-primer compression: the anti-pattern section has a 2,800-byte budget; the regression also covers the renamed compressed heading so the check cannot silently stop applying.
- Always-loaded budgets: `CLAUDE.md` tightened to 2,560 bytes and the primer to 10 KiB.
- Evergreen active-agent documentation: one-off audit and issue-summary records are rejected under `docs/agents/`; evidence records belong in `docs/archive/` or are deleted when superseded.

Prose pruned or compressed independently of the narrow eval's over-strong deletion interpretation:

- `CLAUDE.md`: 2,889 to 2,511 bytes; framework/version restatement and duplicated owner-doc rules removed, leaving routing that automation cannot bootstrap by itself.
- `docs/knowledge-primer.md`: 16,381 to 8,299 bytes; duplicated anti-pattern incident detail replaced by owner/regression routing.
- `docs/agents/gh1469-summary.md`: deleted as an unreferenced, superseded issue record.
- `docs/agents/harness-audit-2026-10-02.md` and `docs/agents/infrastructure-audit.md`: moved out of the active agent corpus into `docs/archive/2026-10/` as historical evidence.

## Recurring failure modes converted to checks

- Duplicated incident detail regrowing in the routing primer -> primer section byte budget.
- Skill descriptions becoming a second always-loaded manual -> metadata and byte-budget check.
- Active instructions accumulating one-off audit/summary reports -> evergreen active-doc check.
- Root instructions re-expanding with enforceable owner rules -> always-loaded byte budget.
- Documentation moves breaking local links -> existing local-link check caught and enforced repair of the archived-audit links.

Remaining judgment text should stay progressive-disclosure unless a broader, task-diverse evaluation shows a +2 median benefit for loading it eagerly.
