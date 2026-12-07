# Attention callback replay corpus

Each JSON file covers one wired hook harness. Cases preserve the field names
used by its wire contract, with sanitized session/workspace identities. The
expected decision, Lifecycle Kind and signal health are literal assertions
against the production normalization entrypoint. Malformed JSON, invalid field
types, non-object bodies and unsupported events are included for every harness.

The initial 39 valid cases passed against the original attention classifier
before extraction. They come from the existing attention-route and transcript
adapter tests and the repository's
[harness contract audit](../../../../docs/learning/harness-attention-reliability.md).
These are representative contract fixtures, not newly recorded live callbacks.
They establish parsing/mapping parity, not installed CLI delivery reliability.

| Harness | Wire contract exercised | Coverage limit |
| --- | --- | --- |
| Claude / Anthropic profiles | Stop, idle Notification, permission, question tool, SessionStart | Compatible model profiles resolve to the Anthropic harness |
| Codex | Stop, PermissionRequest, request_user_input, SessionStart, PostToolUse, Interrupt | Tool results resume only with an outstanding approval marker |
| Cline | agent_end, session_shutdown, unprovisioned tool events | No permission, question or idle file hook is provisioned |
| MiniMax Code | Stop, SessionStart, UserPromptSubmit, PermissionRequest, mvs session/workspace | 0.6.13 native Windows TUI hook capture validates the wire shape; live Buildmesh app delivery remains unverified; permission is disabled by launch |
| Kimi Code | Stop, permission/reply, question tool, failure, cancellation, terminal task Notification | Background task completion also requires the ordering fence. Cancellation uses the `Interrupt` event of the Claude-compatible hook family; no live Kimi Esc callback has been captured yet |
| Grok | Stop, idle/permission Notifications, question tool, cancellation | Runtime token validation remains in the HTTP gate |
| Antigravity | Settled/background Stop, neutral PreToolUse | No permission/question observer is provisioned |
| Cursor | Stop with and without pending transcript work | No permission/question observer is provisioned |
| OpenCode | Creation, idle/busy, permission, question/reply, subagent (child session) start/stop | Plugin fields are already projected from native events. `subagent_*` are Buildmesh-synthesized from a child session's lifecycle (recorded run: `tests/fixtures/opencode`), not native OpenCode event names |
| Devin | SessionStart, UserPromptSubmit, Stop (both `stop_hook_active` values), PermissionRequest, PreToolUse/PostToolUse, SessionEnd | `live-*` cases are verbatim stdin captured from devin 3000.14.30821 print sessions on Windows (issue #2862). `synthetic-*` cases clone that envelope for combinations print mode cannot produce: interactive tools never complete there (no PostToolUse capture) and `exit_plan_mode` does not exist outside plan mode. No permission/background distinction exists on Stop |

Unwired harnesses (including passive watcher integrations) do not acquire a
pushed hook strategy through another harness's payload shape. Isolation tests
exercise unknown harnesses, foreign fields and events, and interleaved malformed
Codex / valid Claude callbacks through ordering and lifecycle publication.
