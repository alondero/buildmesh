# Agent Run Record

Status: current

An Agent Run Record answers "what did this Agent Node actually do during its
run?" from the Probe's **Agent Run Record** destination. It is an Agent-lens
view beside Agent Changes, not a section of the Host-wide Agent History list:
the focused node is the subject, and the change-set link opens Agent Changes
for that node. The record is read-only evidence: it does not run a verification
command, block a node, or judge whether the work is correct.

## Wire shape

`get_node_run_record` (desktop Tauri command only) returns `NodeRunRecord`
(`src/types/generated/NodeRunRecord.ts`), built by
`services::node_run_record::read_blocking`:

| Field | Meaning |
|---|---|
| `node_id`, `status` | The node row's identity and lifecycle state when read |
| `observed_at_ms` | The desktop clock at read time |
| `status_since_ms`, `session_started_at_ms`, `created_at_ms` | Own-record timing fields, matching Node Glance |
| `change_set` | Counts over the Node Change Set (committed and uncommitted files since the Base Ref merge-base), or `null` |
| `commits`, `commits_truncated` | Newest-first branch commits since that merge-base, capped at the latest 100 |
| `repository_error` | Why the Git change-set/commit read failed, or `null` |
| `transcript` | `TranscriptRunRecord`: ordered `prompts`, ordered `commands`, `final_message`, and omitted-earlier flags |
| `transcript_unavailable` | Why there is no transcript layer, or `null`; exactly one of `transcript` and this is present |

Each command carries `command`, `kind` (`test`, `build`, `lint`, `other`),
`status` (`succeeded`, `failed`, `unknown`) and `exit_code` when the transcript
recorded a number. Commands and prompts are bounded to the newest entries to
keep the response small; the flags say when earlier entries were omitted.

## Where the facts come from

- **Prompts, commands, outcome, final message:** the harness transcript reader
  (`services::transcript_reader`), behind the same capability gate and secret
  scrubbing as Node Digest and Node Glance. Without a readable transcript the
  destination still shows the node's own records and names the typed reason
  (unsupported, no session, no transcript, unreadable, empty or shape changed).
- **Commands with a recorded result:** Claude Code, Cursor, Command Code, Cline,
  Codex, MiniMax Code and Devin correlate a command tool call with its tool
  result. The outcome prefers a structured exit code where the transcript
  carries one, then an explicit `Exit code N` / `Process exited with code N`
  result line, then a structured success/error flag.
- **Other wired harnesses:** commands are still listed from their tool calls,
  with status `unknown`, because their transcript reader does not correlate a
  result to the call. Harnesses without a reader use the own-record layer only.
- **Files changed and commits:** the Node Change Set summary and a bounded
  `git` commit walk use the one merge-base baseline from ADR 0005, so they
  describe the same branch work as Agent Changes. The destination links to
  Agent Changes for the per-file Node Change Set.

## Command classification

`classify_command` in `services::transcript_reader/run_record.rs` classifies
the command string, not the agent's prose:

- **test:** test runners and test scripts (`vitest`, `jest`, `pytest`, `cargo
  test`, `go test`, `npm test`, `npm run test:*`, `npm run verify`, …)
- **build:** compilers and build scripts (`tsc`, `vite build`, `cargo
  build`/`check`, `go build`, `npm run build`, `make`, …)
- **lint:** linters and formatting checks (`eslint`, `cargo clippy`, `cargo fmt
  -- --check`, `go vet`, `biome check`, `npm run lint`, …)
- **other:** everything else

A compound shell command is split into its segments and takes the strongest
verification kind present (test, then lint, then build). A file path or
argument that merely mentions `tests` does not classify a command.

## Final message beside the last results

The Probe shows the agent's final message beside the last recorded test, build
and lint command. A message saying "tests pass" and a last test command that
failed (or "No test command was run") are therefore visible together without
the reader trusting the closing summary. This is presentation, not a gate: no
Circuit step or node rejection is driven by it.

## Scope decisions

- **Desktop Probe only.** The destination is not exposed through the
  Coordinator `/nodes*` API or the mobile client in this slice; those surfaces
  keep their existing Node Digest, Node Glance and log reads.
- **Beside Agent Changes, not inside Agent History.** Agent History remains the
  Host-wide lifecycle finder; Agent Run Record is a focused Agent-lens
  destination that follows selection like Agent Changes.
- **Bounded reads.** The structured readers stream one transcript file and
  bound retained prompts and commands; the generic fallback reads the bounded
  tail used by other readers. The destination polls only while open and
  visible.
- **Read-only.** Buildmesh only reads its database, Git metadata and the
  harness transcript.

Source: `src/components/Probe/AgentRunRecordTab.tsx`,
`src/lib/nodeRunRecord.ts`, `src-tauri/src/services/node_run_record.rs`,
`src-tauri/src/services/transcript_reader/run_record.rs`.
