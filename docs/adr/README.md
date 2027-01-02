# Architecture Decision Records

ADRs capture decisions whose rationale should survive the implementation that
created them. Each record must state its status. A proposed or superseded ADR
must not be used as a current product promise without checking the live code
and the current user/developer guide.

Partial supersession is recorded in the successor record: it names the mandate
it reverses, links back to the record it supersedes, and states which of that
record's decisions still stand. The superseded record is not edited to point
at its successor, so a reader arriving from an old link should check the
successor's status before treating the old text as current.

## Current decision areas

| Area | Relevant records |
|---|---|
| Domain, IPC, and shared contracts | [ADR 0009](0009-shared-rust-ts-types-via-ts-rs.md), [ADR 0010](0010-tauri-ipc-wrapper-over-codegen.md), [ADR 0013](0013-rename-ipc-surface-to-node-mesh.md), [ADR 0037](0037-generated-harness-capabilities-catalog.md), [ADR 0058](0058-pr-github-service-ownership.md) (the PR repository identity and wire shapes live behind `services/github`), [ADR 0069](0069-frontend-stores-coordinate-by-direct-calls.md) (frontend stores call each other directly; listeners dispatch through a narrow action surface) |
| Git, worktrees, and sync | [ADR 0001](0001-auto-sync-mesh-on-node-spawn.md), [ADR 0002](0002-allow-branched-worktree-creation-on-dirty-mesh.md), [ADR 0003](0003-buildmesh-owns-worktree-creation.md), [ADR 0004](0004-optimistic-node-close-deferred-worktree-removal.md), [ADR 0005](0005-diff-against-merge-base.md), [ADR 0006](0006-mesh-health-recovery-ux.md), [ADR 0007](0007-extract-git-module.md), [ADR 0020](0020-background-mesh-sync-and-spawn-fetch-ttl.md), [ADR 0022](0022-fetch-always-gate-only-the-pull.md), [ADR 0033](0033-ff-pull-blocked-only-by-overlapping-local-changes.md), [ADR 0043](0043-actionable-blocked-worktree-cleanup.md) (partially supersedes ADR 0004's failure surfacing), [ADR 0044](0044-directory-junction-is-a-directory-for-ignore-rules.md) (a junction is a directory when ignore rules are matched), [ADR 0067](0067-worktree-removal-recovers-from-handle-holders.md) (removal recovers from handle holders; partially supersedes ADR 0043) |
| Agent process and harness architecture | [ADR 0011](0011-autopilot-session-wrapup.md), [ADR 0012](0012-windows-appcontainer-agent-sandbox.md), [ADR 0014 sandbox pivot](0014-pivot-windows-sandbox-off-appcontainer.md), [ADR 0014 harness/provider split](0014-separate-harnesses-from-providers.md), [ADR 0016](0016-spawn-menu-harness-grouped-multi-harness-providers.md), [ADR 0019](0019-pre-spawn-worktree-pool.md), [ADR 0024](0024-assign-session-ids-not-capture-and-reuse-worktrees-on-resume.md), [ADR 0042](0042-sandbox-developer-gate-and-fail-closed.md) (gates the sandbox behind `BUILDMESH_SANDBOX=1`), [ADR 0051](0051-pairing-verification-warns-not-gates.md) (the pairing verification warns; it does not gate the launch), [ADR 0074](0074-freebuff-runs-only-as-its-own-official-client.md) (Freebuff runs only as its own client; partially supersedes ADR 0024 and ADR 0048 for Freebuff) |
| Remote access and security | [ADR 0008](0008-coordinator-control-api.md), [ADR 0015](0015-two-tier-api-roles-and-header-auth.md), [ADR 0017](0017-opt-in-lan-exposure-and-self-signed-tls.md), [ADR 0018](0018-persistent-device-sessions-and-revocation.md), [ADR 0023](0023-ws-ticket-per-caller-rate-cap.md), [ADR 0025](0025-provider-credential-vs-pairing-endpoint.md), [ADR 0034](0034-pairing-tickets-and-trusted-root-rotation.md), [ADR 0040](0040-state-recovery-snapshot-export-restore.md), [ADR 0045](0045-android-background-agent-notices.md), [ADR 0057](0057-device-session-expiry-and-single-credential-walk.md) (device sessions expire; one credential walk resolves role and device) |
| UI, usage, and circuits | [ADR 0026](0026-openai-and-codex-usage-meters.md), [ADR 0027](0027-circuit-canvas-editor-on-react-flow.md), [ADR 0028](0028-circuit-run-capacity-contract.md), [ADR 0029](0029-probe-context-lenses.md), [ADR 0030](0030-titlebar-navigation-on-demand-inspector.md), [ADR 0031](0031-palette-tool-discovery.md), [ADR 0032](0032-probe-working-set-tabs.md), [ADR 0037](0037-usage-last-known-fallback.md), [ADR 0041](0041-disclosure-over-capture.md) (supersedes ADR 0029's pinning mandate), [ADR 0042](0042-retire-per-circuit-step-budget.md) (accepted; partially supersedes ADR 0028's step budget), [ADR 0048](0048-result-file-turn-completion.md) (result-file turn completion), [ADR 0055](0055-circuit-control-workflows.md) (Circuit control workflows behind one transport-independent module), [ADR 0064](0064-probe-choice-strip-two-form-grammar.md) (Probe selection controls follow a two-form grammar behind one seam), [ADR 0066](0066-single-inspector-toggle.md) (one Inspector toggle stays in the title bar), [ADR 0077](0077-android-follows-phone-appearance.md) (Android follows the phone's light/dark appearance), [ADR 0084](0084-probe-scope-is-a-label.md) (Probe scope is a label, not a control; replaces proposed ADR 0052) |
| Desktop readiness and navigation | [ADR 0039](0039-desktop-audit-navigation-and-readiness.md), [ADR 0049](0049-retire-sidebar-attention-view.md) (retires ADR 0039's sidebar Attention view; its no-band-label clause is partially superseded by ADR 0065), [ADR 0079](0079-sidebar-mesh-header-is-one-line.md) (one-line mesh header; one colour pill recolours and reorders, superseding ADR 0065's split controls), [ADR 0078](0078-attention-tiers-for-a-human-on-the-loop.md) (information is placed by attention tier; at-rest budgets for the sidebar and title bar), [ADR 0053](0053-retire-filtered-view-mode.md) (retires ADR 0039's Filtered view mode; search narrows the chosen scope) |
| State, backup, and recovery | [ADR 0040](0040-state-recovery-snapshot-export-restore.md) |
| Window chrome and keyboard | [ADR 0035](0035-native-windows-caption-button-affordances.md), [ADR 0036](0036-macos-traffic-light-affordances.md), [ADR 0067](0067-window-scoped-app-shortcuts.md) (app shortcuts are matched inside the window, never registered OS-wide) |
| Release and distribution | [ADR 0021](0021-auto-updater-and-github-releases.md) |

- [0046: WSL linked-worktree trust](0046-wsl-linked-worktree-trust.md)

## Adding an ADR

Use the next numeric filename and include:

1. Status (`proposed`, `accepted`, `superseded`, or `rejected`).
2. Context and the problem being decided.
3. The decision and its important invariants.
4. Alternatives considered and why they were rejected.
5. Consequences, migration/compatibility notes, and verification evidence.
6. Links to the current user or developer documentation when the decision is
   user-visible.

- [0045: Companion CLI tool boundary](0045-companion-cli-tool-boundary.md)

- [0047: Backend responsibility modules](0047-backend-responsibility-modules.md)

- [0049: Retire the sidebar Attention view and the Active band label](0049-retire-sidebar-attention-view.md)

- [0050: OpenCode major-version and node configuration isolation](0050-opencode-major-version-isolation.md)

- [0051: The pairing verification warns; it does not gate the launch](0051-pairing-verification-warns-not-gates.md)

- [0052: Probe scope uses progressive disclosure](0052-probe-scope-progressive-disclosure.md) (proposed, never accepted; replaced by ADR 0084)

- [0053: Retire the Filtered view mode; search narrows the chosen scope](0053-retire-filtered-view-mode.md)

- [0054: The Node Glance is read on demand from the transcript readers](0054-node-glance-on-demand.md)

- [0055: Circuit control workflows live behind one transport-independent module](0055-circuit-control-workflows.md)

- [0081: Browser tabs embed the OS webview through wry](0081-embed-the-os-webview-for-browser-tabs.md)

- [0056: PTY output credit belongs before Channel storage](0056-pty-output-credit-window.md)

- [0057: Device Sessions expire, and one credential walk answers everything](0057-device-session-expiry-and-single-credential-walk.md)

- [0058: PR repository identity and wire shapes live behind `services/github`](0058-pr-github-service-ownership.md) (partially supersedes ADR 0047's PR wire-DTO placement)

- [0059: Count delivered events at the renderer IPC boundary](0059-single-renderer-event-transport.md)

- [0060: Normalize repository text to LF in Git](0060-normalize-repository-line-endings.md)

- [0061: Ratchet source comments against the Git comparison base](0061-source-comment-ratchet.md)

- [0062: Resolve Probe blockers from the open issue feed](0062-resolve-blockers-from-the-issue-feed.md)

- [0063: Bound the changed-file reads by a window, not by degradation](0063-bound-the-changed-file-reads.md)

- [0064: Probe selection controls follow a two-form grammar behind one seam](0064-probe-choice-strip-two-form-grammar.md)

- [0065: The sidebar names the inactive mesh band at its boundary](0065-sidebar-inactive-band-boundary.md)

- [0066: A single Inspector toggle stays in the title bar](0066-single-inspector-toggle.md)

- [0067: Worktree removal recovers from handle holders before it asks the user](0067-worktree-removal-recovers-from-handle-holders.md)

- [0068: Machine Load samples in the background and speeds up only while it is read](0068-machine-load-demand-paced-sampling.md)

- [0069: Frontend stores coordinate by direct calls through narrow action surfaces](0069-frontend-stores-coordinate-by-direct-calls.md)

- [0070: SubQ Snap is an opt-in Circuit classifier that never guesses](0070-subq-snap-opt-in-circuit-classifier.md)

- [0071: The Coordinator API is also an MCP endpoint on the embedded server](0071-coordinator-mcp-endpoint.md)

- [0072: Bound large-file diffs behind an explicit load](0072-bound-large-file-diffs-behind-an-explicit-load.md)

- [0073: Worktree Environment — a port block, variables and a setup command per Worktree Node](0073-worktree-environment.md)

- [0074: Freebuff runs only as its own official client, with a person typing every prompt](0074-freebuff-runs-only-as-its-own-official-client.md)

- [0075: Mesh Chat reads files only inside the authoring checkout and opens them only in the External editor](0075-chat-files-stay-inside-the-authoring-checkout.md)

- [0076: A Mesh Setup node gets a token for its own Mesh's settings, and only proposes them](0076-mesh-setup-scoped-mcp-token.md)

- [0077: Android follows the phone's light/dark appearance](0077-android-follows-phone-appearance.md)

- [0078: Information is placed by attention tier, for a person on the loop](0078-attention-tiers-for-a-human-on-the-loop.md)

- [0079: The sidebar mesh header is one line, with one colour pill for recolour and reorder](0079-sidebar-mesh-header-is-one-line.md)

- [0080: Usage burn rate comes from readings already taken](0080-usage-burn-rate-from-readings-already-taken.md)

- [0082: Claude cloud sessions are outside participants, driven through the user's own CLI](0082-claude-cloud-sessions-are-outside-participants.md)

- [0083: Local verify runs what a diff can affect, and CI runs everything](0083-local-verify-runs-what-a-diff-can-affect.md)

- [0084: Probe scope is a label, not a control](0084-probe-scope-is-a-label.md)

- [0085: A Temporary Mesh owns its folder, and only discard deletes it](0085-temporary-mesh-owns-its-folder.md)

- [0086: Devin pull requests are answered on GitHub](0086-devin-pull-requests-are-answered-on-github.md)

- [0087: A temporary clone is discarded when its last agent closes](0087-temporary-clone-is-discarded-with-its-last-agent.md)

- [0088: Agent windows open on a second Windows desktop](0088-agent-windows-open-on-a-second-desktop.md)

- [0089: The Uplink projects the transcript and never replaces the terminal](0089-uplink-projects-the-transcript.md)

- [0090: Uplink commands come from the agent's CLI](0090-uplink-commands-come-from-the-cli.md)
