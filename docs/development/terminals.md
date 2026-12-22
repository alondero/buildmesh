# Terminals and PTY transport

Status: current

## Terminal Persistence (CRITICAL)
Startup identity recovery (#1555) lives in `services/session_recovery.rs`. List all Suspended nodes before recovery, including NULL/empty CLI session IDs; never restore the old SQL filter or one-time Codex migration gate. A NULL `session_started_at` is the explicit legacy/missing-generation state and reads as `None` (`db::session_started_at_ms`, issue #1645): recovery anchors on the node's creation time under the ambiguity guard instead of erroring on the NULL column, and never guesses between candidate sessions. Historic recovery requires an unambiguous workspace/time match and a conditional write against the original fresh-start timestamp. Fresh intent atomically clears identity and records that timestamp; Resume preserves it. Missing-ID legacy nodes may be approval-gated and must not be auto-started by transcript matching. See [node-resume-recovery.md](../learning/node-resume-recovery.md) for provider evidence, limits, and test coverage.

`TerminalManager` is a **singleton**. xterm.js instances survive React remounts via a hidden container stack. Never call `dispose()` on a terminal unless the agent node is explicitly deleted or archived — see `src/components/Terminal/Terminal.tsx` and *Archived nodes release their terminals* below. Disposing a live node's terminal causes permanent blanking.

## Archived nodes release their terminals (issue #3138)
When a node's status becomes `archived`, `agentNodeStore` disposes its terminal: the `agent-lifecycle` patch (`patchAgentNode`) and the `fetchAgentNodes` reconcile both call `disposeTerminal`, which unsubscribes the output channel and drops the xterm, its addons, the writer sink and the link router. Reconcile covers both shapes — an archived row in the snapshot and a row absent from it, because `list_agent_nodes` excludes archived rows. The archived row itself stays for history and resume; disposing is not deleting, and a failed fetch disposes nothing. A React remount, mesh switch or pane unmount still only detaches. Restoring a node (reopen → suspended) recreates the terminal on its next mount: `getOrCreate` builds a fresh xterm and re-subscribes, so bytes buffered before that subscription replay in order and a resumed harness redraws its transcript — the same recovery as after an app restart, where scrollback is likewise not retained. There is deliberately no LRU cap on detached live-node terminals: retention across remounts is the contract above, and archive disposal bounds the growth that actually leaked. Pinned by `tests/unit/agent-node-store.test.ts` (`archived terminal disposal (issue #3138)`) and `tests/integration/archived-terminal-dispose.test.tsx`.

## Solo grid terminal retention (issue #3155)
When Single is entered from a grid whose sequence contains the soloed node, `AgentNodeView` keeps rendering that same grid layout with `soloNodeId` rather than swapping to a separate one-card branch. `ResizablePanes` and `GridSplitter` expand the solo card and CSS-hide the other cards without unmounting their `NodeCard`/`AgentTerminal` instances, so the xterm element, scroll position and WebGL addon survive Single ↔ grid transitions. A node outside the source grid still uses the separate Single branch. Hidden cards pass `terminalVisible=false`, which keeps the terminal attached but moves its output to background cadence; hidden or zero-sized panes are not fitted, because that would collapse their PTY dimensions. `WebglRendererPool` defaults to 12 live contexts: enough for a six-terminal Mesh Grid plus utility panes, while remaining below Chromium's approximate 16-context page budget. Hidden agent terminals keep their renderers when capacity allows but become the first eviction candidates; becoming visible again reactivates the renderer if capacity pressure evicted it. Repeated fits at unchanged dimensions do not repeat `resize_agent`; the post-spawn reconciliation remains forced because a new agent process must receive the current size even when it matches the previous request.

The WebGL cap exists because a live renderer holds a GPU context. Chromium's per-page budget is about 16 contexts; the original smaller LRU cap was crash mitigation after context creation/eviction churn preceded NVIDIA driver resets. Raising the process-wide pool to 12 keeps headroom inside that budget while covering a six-terminal grid and utility panes. Pool keys are namespaced as `agent:<nodeId>` and `buildRun:<sessionId>|<mode>|<useWorktree>` because the registries use colliding numeric id spaces. `activate` reserves the LRU slot synchronously while `loadWebglRenderer` dynamic-imports the addon; a release that lands before construction completes uses the loader's deferred-dispose path. Attach receives the card's visibility so a hidden initial mount does not claim a GPU slot or foreground output; becoming visible later reactivates both through `setOutputForeground`. A context loss reports through the loader's `onLost` callback, which removes the dead entry from the pool and frees its LRU slot, so the next attach for that key creates a fresh addon instead of reviving the dead slot and the renderer health line stops counting it. Duplicate or late loss callbacks are ignored once the addon was released or its slot was replaced.

`node scripts/terminal-switch-probe.mjs --serve` renders six mock-IPC terminals, repeats Single ↔ Mesh Grid switches, and reports click-to-paint, long-animation-frame, IPC, retained-xterm and live-WebGL counts as JSON. The probe is a measurement harness rather than a CI gate because click latency is machine-sensitive.

## Focus when a terminal attaches

Activating a node focuses its terminal. Explicit activation carries `focusTerminal` through `focusNode` into `useNodeActivityStore.terminalFocusRequests`; that pending per-node request is the focus pulse, so clicking the already-active node still reaches the terminal; the terminal consumes it when observed so a later remount cannot replay it. Keyboard activation inside the activity tabs passes false and keeps focus on the tab. Activation records the element that held focus at the click. The xterm chunk can still be loading, or a preserved xterm can still be re-attaching to a newly mounted pane, so the focus runs when `attach` resolves. A remembered activation takes effect when focus is still on that activation-time element, on the document body, or already inside the terminal. `focusOnAttach` suppresses only cold-attach focus; an explicit remembered activation still applies. A cold mount focuses the terminal when focus is on the document body or already inside the terminal. A request is dropped instead of focusing a terminal covered by the circuit editor or by a diff overlay whose lens still matches. The focus guardian restores the terminal after focus has fallen to `<body>` while that node is active and the window is focused.

`shouldAdoptTerminalFocus` in `src/components/Terminal/terminalFocus.ts` is that decision. `tests/integration/terminal-focus-guardian.test.tsx` holds `attach` open to pin a late resolve. The Probe scope disclosure closes on blur, and a late focus was dismissing it in `ui-shot-probe-header.steps.mjs`.

## Terminal creation is cancellable at every await (issue #2016)
`TerminalRegistry.getOrCreate` creates a `PendingCreation` alongside the in-flight `doCreate` promise, and every resource `doCreate` acquires is registered with that record as it is acquired: the xterm, its resize scheduler, the writer sink, the font-size and theme entries, both `listen` handles, and the binary PTY Channel. `dispose(nodeId)` marks an in-flight creation cancelled and releases what it already owns, so a node deleted while the lazy chunk fetch, a listener registration or the Channel subscription is still in flight never publishes a terminal and never retains a writer entry, a font-size or theme entry, or a listener. `doCreate` checkpoints after each await, abandons the creation, and — because the record is already closed — releases anything a late await acquires instead of parking it. A failure at any stage unwinds the same list, and the unsubscribe for the Channel is chained *behind* its subscribe so a deletion mid-registration still drops the Channel instead of racing it. The record is dropped when the creation settles; there is deliberately no deleted-id tombstone map, and `detach` never cancels anything — an unmount or mesh switch must leave the surviving node's terminal untouched. `destroy()` cancels in-flight creations and releases a module-level `listen` handle that resolves after teardown. `BuildRunTerminalRegistry` reaches the same outcomes through its own `PendingCreation` record plus the per-session queue.

## Build/Run terminal process identity

`build_run` returns the Rust-side generation assigned to the spawned PTY, and `BuildRunTerminalRegistry` matches `build-run-exited-{sessionId}` events against that returned generation. A delayed exit from a previous incarnation must not mark its replacement exited or write a false `[process exited]` banner. A fast shell can exit before the `build_run` invoke resolves; the listener records that pending exit generation and reconciles it when the response arrives. Pinned by `tests/unit/build-run-terminal-persistence.test.tsx`.

## xterm + addon lazy-load (issue #1568)
`@xterm/xterm` and the five `@xterm/addon-*` packages add ~490 kB minified / ~130 kB gzip (measured chunk sizes at the issue-#1750 baseline build) to the desktop entry chunk if statically imported — too big to pay for users who never open a canvas. `TerminalRegistry.doCreate` and `BuildRunTerminalRegistry.doCreate` keep the runtime imports behind `await import(...)` inside the function body and use `import type { Terminal }` (and the other addon classes) at module scope, so Rollup erases the types and the dynamic imports emit a separate chunk fetched only when a terminal pane is first attached. `WebglRendererPool.activate` dynamic-imports `loadWebglRenderer` (which carries `@xterm/addon-webgl`); the pool reserves the LRU slot synchronously and schedules the renderer attach inside the awaited promise. **Do not** revert to static `@xterm/xterm` imports — see the budget cap at `scripts/bundle-budget.json`; the initial-JS ceiling (the entry chunk plus its static-import closure, since issue #1750) is enforced by `scripts/check-bundle-size.mjs` and CI. The budget bounds *how large* the initial JS may get, not *what belongs in it*, so the split itself is gated separately by `scripts/check-bundle-composition.mjs`: it fails when a forbidden module's lazy chunk disappears (its code was inlined into the entry chunk) or becomes reachable through a static `import` edge, and names the eager import that caused it. Its forbidden list is every module the app reaches through `import()` — the xterm packages plus the lazy `loadUnicode11Widths` wrapper, the lazy Probe tabs, and the cold-only surfaces that carry their own libraries (the circuit canvas editor, the settings modal and the remote-access modal) and, since issue #1750, the App-level surfaces (workspace canvas, Probe panel shell, omnibar and the on-demand modals), all behind `src/components/lazySurfaces.ts` — so adding a dependency that should stay lazy means adding it there too. Two pre-existing Vite warnings remain (`Terminal.tsx` and `agentNodeStore.ts` are both statically and dynamically imported) because the dynamic imports in `meshStore.deleteMesh` are load-bearing workarounds for the `meshStore → agentNodeStore → Terminal.tsx → uiStore → meshStore` ESM cycle (`src/stores/meshStore.ts:5`); clearing them requires restructuring the store layer, which is out of scope for the cold-only-surface mandate.

## Link clicks have exactly one owner
A press on a terminal link reaches two independent owners inside xterm. The `Linkifier` activates the link — an OSC 8 hyperlink through the `linkHandler` option (what Codex emits), a plain printed URL through `WebLinksAddon` — and, whenever the agent's TUI has turned mouse tracking on (`CSI ? 1003 h` with `CSI ? 1006 h`, which Codex does), xterm *also* forwards the press to the PTY as an SGR mouse report. Codex answers a press on its own OSC 8 hyperlink by opening that URL itself (`codex-rs/tui/src/tui/link_pointer.rs` → `open_url_in_browser`), so one click in a Codex session opened two browser tabs, while a harness printing plain URLs only ever reached ours.

The press cannot simply be left to the agent: xterm records the link under the pointer on `mousedown` and activates on `mouseup` only when that record survived, so suppressing the press also cancels our own activation. While the PTY app owns mouse input, `TerminalLinkRouter` (`src/components/Terminal/TerminalLinkRouter.ts`) therefore owns the whole gesture around a link. It tracks the hovered link from both providers' public `hover`/`leave` callbacks, stops a left press on a link in the capture phase on `term.element` — before xterm can forward it or record it — and opens the URI on the release, when press and release land on the same link.

Both halves of the gesture have to be withheld. xterm keeps a `_mouseDownLink` from earlier gestures and never clears it after activating, so a link clicked before the agent enabled mouse tracking leaves a release that can still activate it; letting that release through would reopen a link the router already opened. Clearing the hovered link after a click is equally wrong, because xterm only re-resolves the hovered link when the pointer moves to another cell — the next click on the same link would arrive with no hover event and escape to the agent. A press away from a link, and every non-primary button (Codex binds right-click to paste), is untouched and still reaches the agent.

"Hovered link" means the link's identity, not its text: the router keeps the hover `range` alongside the URI and compares both, as xterm's linkifier does (`Linkifier.ts:395-401`). A URI alone is not an identity, so the same URL printed twice is two links and a gesture that starts on one and ends on the other opens neither.

The router is dynamically imported alongside xterm and its addons in `doCreate` (see *xterm + addon lazy-load*), because it is only reachable from there and a static import of it broke the entry-chunk budget in `check:bundle`. It binds after `term.open()` (its press guard lives on `term.element`, its release guard on `document` so a release outside the terminal still ends the gesture) and is idempotent per element, so a re-attach re-parents the element without stacking listeners. `openLink` stays the only sink, so the Tauri WebView never navigates (it opens the system browser or the node's [Browser tab](browser-tabs.md)), and `allowNonHttpProtocols` stays unset. Behaviour is pinned by `tests/unit/terminal-link-router.test.ts` and was checked against real xterm 6 for the Codex shape, repeated clicks without pointer movement, mouse tracking switched on after an untracked click, the plain-URL shape, a press off the link, a gesture released off the link, and a drag between two occurrences of the same URL.

## Mobile terminals scroll by touch, through one shared bridge
xterm.js v6 replaced its native overflow-scroll viewport with VS Code's `SmoothScrollableElement`, so `.xterm-viewport.scrollTop` is not the scroll axis — that element is a positional shell now, and the synthetic scrollbar re-syncs any `scrollTop` mutation back to zero. That scroller answers the mouse wheel only, and a phone has none. `attachTouchPan` (`src/components/Terminal/attachTouchPan.ts`) is the bridge: it measures the row height from the DOM renderer's `.xterm-rows`, accumulates the drag's pixel delta so a slow gesture still crosses a row, and drives xterm's public `term.scrollLines()`. Multi-touch is ignored so the gesture does not fight the OS, and `preventDefault` on `touchmove` keeps the WebView from claiming the drag.

Both mobile terminal surfaces use that one module: the browser mobile client (`src/mobile/screens/TerminalScreen.tsx`) and the native Android client's WebView bundle (`android/terminal/terminal.js`). A second copy would let the native client drift back to the state it shipped in, where a finger could not move the scrollback at all. The wiring is pinned behaviorally: `tests/e2e/mobile-terminal-scrollback.spec.ts` (issue #2897) pans a real xterm in the real browser `TerminalScreen` into its scrollback and back via Latest, and the Android instrumentation test does the same with a real WebView swipe and Latest tap. `tests/unit/mobile-terminal-touch-scroll.test.ts` keeps the one static assertion those cases do not make — that only the shared module calls `scrollLines(` — so a private second copy calling it fails that assertion.

Touch scrolling is what makes a phone's terminal usable, and the soft keyboard is why: it shrinks the visible pane, so a shorter view has to be scrollable to stay worth reading. Each client therefore also reports when the viewport leaves or returns to the live tail, and offers a way back to it — the browser client's "Jump to latest output" pill, and the native pane's **Latest** app-bar control, which the WebView drives over the `BuildmeshTerminal` bridge (`scrollState(atBottom)` in, `buildmeshScrollToBottom()` out). Without that way back, a phone that panned into the history could only return to the tail by dragging the whole history forward again.

Both clients also use `attachMobileTerminalLinks` for plain HTTP(S) URLs and
OSC 8 hyperlinks. A short tap resolves the link through xterm's public hover
callbacks; non-bubbling mousemove probes on `.xterm-screen` keep that lookup
away from the parent's PTY mouse reporting. Drags, multi-touch and cancelled
touches do not activate links. The browser client opens a separate tab with
`noopener,noreferrer`; Android hands the URL to its HTTP(S)-only
`BuildmeshTerminal.openUrl` bridge and launches a browsable `ACTION_VIEW`
intent. The terminal WebView continues to block navigation. Regression coverage
lives in `tests/e2e/mobile-terminal-links.spec.ts` and the Android
`TerminalRenderingTest` instrumentation test.

## Mobile terminal input is separated from xterm output

The browser mobile terminal treats xterm as display-only: `disableStdin` is set
and no `term.onData` output is forwarded to the PTY. This is both an input-owner
boundary and a query-replay guard. xterm's parser answers device-attribute and
status queries through the same `onData` path as keystrokes, so forwarding it
would let replayed terminal output masquerade as fresh phone input. The hidden
textarea in `src/mobile/screens/TerminalScreen.tsx` is the input owner instead;
`src/mobile/terminalInput.ts` translates keys, IME differences and compose
paste. Accepted input records `TerminalWriter` activity after the websocket
write, preserving the interactive echo fast path without treating failed sends
as input. The native Android client uses the same separation in its WebView
bundle; keep the two implementations aligned when changing key encoding,
composition or paste behavior.

## Command Code keyboard (Ink 7)
Command Code's Ink TUI can swallow keys when xterm.js leaves an unmatched bracketed-paste wrapper, or when the CLI's kitty-keyboard probe races ConPTY. Agent terminals for the `commandcode` harness set xterm.js `ignoreBracketedPasteMode`; other harnesses keep bracketed paste so a multi-line paste stays one prompt. Spawn sets `TERM_PROGRAM=vscode` so Command Code skips the probe. Every agent PTY is a real terminal: `wrap()` drops inherited `NO_COLOR` / `TERM=dumb` / `FORCE_COLOR=0` and sets `TERM=xterm-256color`, `COLORTERM=truecolor`, and `FORCE_COLOR=3` (and puts those keys on `WSLENV`).

## Windows terminal identity and win32 input mode

Windows Devin launches identify the rendering host as Buildmesh by setting `TERM_PROGRAM=Buildmesh` in the Devin adapter. That label is scoped to Devin on Windows; the harness launch contract fixture pins the other platform and harness rows without it.

`TerminalRegistry` also tracks the child application's explicit win32-input-mode request (`CSI ? 9001 h` / `CSI ? 9001 l`) through xterm.js parser handlers. While mode 9001 is enabled, Shift+Enter is written as the Windows Enter+Shift key record (`Vk=13`, `Sc=28`, `Uc=13`, `Kd=1`, `Cs=16`, `Rc=1`); while it is disabled or was never requested, input remains the normal xterm.js encoding. `tests/unit/win32-input-mode.test.ts` and `tests/unit/terminal-registry.test.ts` pin the mode transitions, exact bytes and fallback path. This is deliberately a narrow opt-in input path rather than a global Windows keyboard rewrite or a complete console key-record implementation.

## PTY input

Terminal handovers to Codex use `agent::handover::prepare` before prompt
delivery. Selections longer than 256 Unicode characters are written intact as
UTF-8 to a unique file under the app data directory's `handovers/node-<id>/`;
only a single-line instruction with the agent-visible path reaches the
terminal or initial launch prompt. Existing-node handovers and new-node
`SpawnIntent::Handover` launches share this policy, including saved Codex launch
configurations. Short selections and other harnesses retain inline delivery.
A save failure rejects the handover; it does not fall back to a long paste. If
staging fails for a newly created node, Buildmesh deletes that unstarted node;
if deletion also fails, the spawn error reports both failures.
When an existing-node PTY rejects a pointer before accepting it, only that
attempt's file is removed. Accepted pointers keep their files across process
exit and restart, and permanent node deletion removes the node's handover
directory.

Each `write_to_agent` call enqueues one buffer. The per-agent writer thread drains that buffer with a single `write_all`. xterm's paste is one data event, so a large or multi-line paste stays one write, including its bracketed-paste markers. Do not split or pace that write to work around a slow provider. The multi-second stall on a large Windows paste is the provider reading console input one record at a time; evidence and the upstream reader change are in [Large paste latency](../learning/large-paste-latency.md).

The queue is bounded twice: by message count (`PTY_WRITER_CHANNEL_CAPACITY`, 64) and by buffered bytes (`PTY_INPUT_QUEUE_BYTE_CAPACITY`, 1 MiB). The byte bound is tracked in an `InputQueueGauge` rather than read off the channel, because `SyncSender` exposes no depth introspection. A refusal is a typed `InputDisposition` — `Accepted | Backpressured | Closed` — returned to the caller, and is never dropped behind a success. `Backpressured` means the buffer was **not** queued: the input decoder does not advance, and no activity or first-user-input telemetry fires. That is what makes retrying the identical bytes safe — a refusal cannot duplicate. Only `Accepted` may clear attention, mark a coordinator prompt delivered, or record a first user input.

Each transport turns that one verdict into its own consequence. The desktop client holds the exact bytes in a single ordered retry buffer at the transport seam (`src/lib/terminalInputQueue.ts`) and surfaces a stalled-input badge only once bytes have been held past the buffer's own threshold, so an ordinary burst of typing shows nothing. The coordinator treats `Backpressured` as its own `DriveError` so `drive_node_idempotent` takes `release_claim` and never finalizes a `delivered` verdict; the circuit retries a bounded number of times and then fails loudly, because a refused Enter must not leave a prompt staged in an agent's input box forever. Mobile's HTTP route returns a typed body plus `Retry-After`, and its fire-and-forget WebSocket emits `terminal-input-stalled` on the existing broadcast, since the socket has no inbound channel to acknowledge on. Queue depth and bytes are on the `DIAG` line as `pty_qmsg=` / `pty_qbytes=`. A buffer larger than the whole byte cap is still admitted when the queue is empty, so the bound can never make an oversized paste undeliverable, and splitting one to fit would break the whole-paste rule above.

Desktop clipboard paste into native Windows Grok uses its Ctrl+V command
instead of streaming clipboard text. `TerminalRegistry.pasteClipboard` owns
keyboard and context-menu delivery; its persistent element captures browser
paste before xterm. `Terminal` selects this policy only for Grok on a Windows
host with a Windows node. WSL and mobile/remote paste must send their own text,
since they do not share the desktop clipboard. Programmatic `term.paste(text)`
retains its existing semantics.

Backend prompt injection (`agent::prompt_delivery::PreparedPrompt`, used by
"Handover to node" and by Circuit prompt dispatches including turns, continuations,
and nudges) cannot use the clipboard, so it fixes the paste body instead. The
coordinator's `AgentDriver::send_prompt` is single-line by contract and bypasses
staged delivery. ConPTY turns every pasted byte into a key event: an LF is dropped
and a CRLF is an Enter. A terminal selection is CRLF-joined on Windows, so an
unmodified Grok handover submitted line 1 and queued the rest as separate messages.
A harness whose adapter returns true from `paste_requires_cr_newlines` (Grok and
Codex) gets CR line endings inside the bracketed paste, which is what xterm.js sends
for a manual paste. Other harnesses keep their line endings as given, but any prompt
containing CR or LF is treated as multiline: bracketed by `injection_payload` and
subject to the adapter's rendered-paste gate (such as Codex and Muse) when
the caller explicitly requires observation. Ordinary prompts retain their
timed settling and one Enter, plus the defensive Enter described in
[automated prompt delivery](agent-nodes.md#automated-prompt-delivery-issue-2674). Raw `write_to_agent` stays on its
direct bounded queue path; it never enters readiness/submission coordination.
See [automated prompt delivery](agent-nodes.md#automated-prompt-delivery-issue-2674)
for delivery modes and typed outcomes. See the
[Grok paste investigation](../learning/grok-terminal-paste.md) for runtime evidence.

A harness with its own paste gate may need two texts rather than one. Codex's
split-marker gate keeps `codex_sanitized_text` (the payload: control-stripped, line
endings as `prepare` resolved them) separate from `codex_composer_text` (the proof:
the same text with CRLF and bare CR collapsed to LF, which is what Codex's
`apply_paste` holds and counts). Codex normalizes line endings *before* counting, so
`[Pasted Content N chars]` is identical for LF, CRLF and CR payloads — the CR the
wire needs costs the gate nothing, and no custom burst-boundary handling is needed.

## PTY output streaming (issue #1385 / #1393)

The backend avoids eager payload allocations in the PTY hot path. After session
capture is complete, preassigned, or known through a hook or rollout poller,
`ChunkCapture::feed` borrows valid UTF-8 from the current read buffer; malformed
bytes retain the per-chunk lossy decoding behavior. Text released from the
capture carry-over remains owned. Prompt-delivery and Circuit observation tails
physically retain up to twice their logical cap before trimming back to the cap;
snapshots and classifier reads still expose only the logical tail. Mesh activity
is noted at most once per 250 ms per reader, and mobile WebSocket history is
locked per node rather than under the shared map write lock. The evaluator consumes the
text synchronously before the next read. The batcher keeps an isolated chunk's
original allocation and reserves the bulk budget when a second chunk arrives.
Both the size threshold and flush window still govern dispatch. Run
`node scripts/bench-session-capture.mjs` to measure decoder allocations,
observation/reader-core time, and batch capacity against the production modules,
or pass `--baseline <commit>` for a comparison. The standalone harness uses
Cargo's cached dependencies offline. Allocated bytes measure cumulative allocator
traffic, not retained memory or app RSS.

Windows builds ship a pinned Microsoft ConPTY DLL and its matching native console
hosts. `build.rs` runs `scripts/prepare-conpty.mjs` to verify the NuGet package
checksum and stage the runtime beside Cargo binaries (including test binaries);
`tauri.windows.conf.json` packages the same files beside the installed executable.
The first Windows build needs Node.js and access to NuGet; subsequent builds use
the verified archive under `src-tauri/target/conpty/`. The staged files and
their folders keep the package's timestamps: Cargo watches them through the
bundle configuration, and anything newer than the build would recompile the crate
once more. The sandbox's owned ConPTY links the bundled DLL's Create/Resize/Close exports, while `portable-pty` loads
the same DLL for ordinary terminals. Keep the DLL and host versions together.
The inbox Windows console can forward DEC 2026 frame-end markers before flushing
its rendered text and cursor restoration, exposing intermediate cursor positions
in xterm. Do not compensate by disabling harness animations or delaying all PTY
output. Live Windows frame-order tests cover both PTY creation paths.

The PTY reader thread still sees each OS `read()` (session-id capture, auto-naming, autopilot). A sibling batcher sends the first read after an idle 8 ms immediately on the leading edge (so an isolated keystroke echo does not wait for the window) and coalesces reads arriving inside the 8 ms window opened by a recent dispatch, up to 32 KiB = four 8 KiB PTY fills. It pushes **raw bytes** over a per-session Tauri `Channel`. The sink type lives in `pty::sink` (`OutputSink` / `OutputSinks`). Agent terminals use `pty::sink::AGENT` via `subscribe_agent_output` / `unsubscribe_agent_output` (`agent::output`). Build/Run terminals use a **sibling map** `pty::sink::BUILD_RUN` via `subscribe_build_run_output` / `unsubscribe_build_run_output` — both surfaces key by the same node id, so sharing a map would paint agent bytes into a Build/Run xterm. Bytes that arrive before the first subscribe are buffered on `OutputSink` and flushed in order — never mixed with the JSON event (those two IPC paths have no ordering). The sink also retains a bounded 128 KiB continuity tail of accepted PTY bytes. A replacement Channel registration (the webview reload or a fresh terminal client reattaching) closes the old credit window, waits for already accepted producer batches, snapshots that tail, and replays it through the new window before any newer live bytes. This is raw byte-stream continuity rather than a serialized screen model: shell output and recent TUI bytes reappear without silently masquerading as a fresh shell, while very old output remains outside the bound. The cap is deliberately a raw byte tail rather than an ANSI-state snapshot: overflow can therefore begin inside an escape sequence, whose suffix is replayed as bytes. Replay drops terminal queries that would make the fresh xterm answer as though historical output were new user input (device attributes, device status, mode/window reports, DECRQSS, and OSC colour queries); a query split across the reattach boundary is held until its completion can be classified. `agent-output` `line` and `build-run-output-{sessionId}` are test injection only. `pty::batch::with_batcher` drops the producer before join (otherwise the reader deadlocks on EOF). The Channel subscription belongs to the persistent terminal, not to one process incarnation: stale-process cleanup, PTY EOF, retry, resume, regenerate, and Build/Run `close_build_run` must preserve it. Agent Node deletion and explicit terminal disposal unregister it. Don't put production PTY bytes back on the JSON event.

The first-spawn path is the load-bearing one. The frontend subscribes as soon as the xterm exists, then `prepare_context` calls `kill_agent` even when there is no process. Unregistering there drops the Channel; the new reader's `ensure()` creates a disconnected pending sink and the viewport shows a cursor with no text. `kill_session` / the PTY-reader epilogue / `close_build_run` must not unregister. Pins: `kill_session_without_process_preserves_output_subscription`, `replacement_reader_reuses_the_live_channel`, `process_lifecycle_does_not_unregister_node_output_subscription`, `agent_and_build_run_maps_do_not_cross_talk`. Frontend: subscribe on `TerminalRegistry` / `BuildRunTerminalRegistry` create, unsubscribe only on `dispose` (never on remount, auto-spawn, detach, or `getOrCreate` reuse).

Tauri's raw Channel transport uses eval below 1 KiB and fetch for larger frames. The pinned runtime materializes both paths as `ArrayBuffer`; older fetch paths may deliver a `Response`. `subscribeAgentOutput` / `subscribeBuildRunOutput` (shared `subscribeRawPtyOutput`) must consume Response bodies asynchronously and serialize those reads with later frames so terminal bytes cannot overtake each other. The boundary-to-xterm regression is pinned in `tests/integration/agent-terminal-auto-spawn.test.tsx` and `tests/unit/build-run-terminal-persistence.test.tsx`.

The raw transport returns cumulative credit through `acknowledge_pty_output`
only after ordered delivery to the consumer. `pty::output_window` admits at
most 64 frames and 256 KiB of unacknowledged raw payload per subscription,
with each frame at most 32 KiB, including Tauri's fetch storage, Channel reordering, and
frontend body reads/queued frames. Tiny frames consume a frame slot too.
The renderer coalesces acknowledgements for up to 16 ms with at most one IPC
in flight per subscription. It returns credit in a microtask when the document
is hidden or pending output reaches half the native window by frames or bytes.
An agent terminal that is not mounted (created and not yet attached, or
detached) waits up to 250 ms instead of 16 ms (issue #3154): each
acknowledgement is a round trip that the synchronous command serves on the
hub's main thread, and nobody is watching that output. `TerminalRegistry`
marks the subscription with `setAgentOutputBackground` on creation, attach and
detach, and attaching moves a pending acknowledgement back to the 16 ms
cadence. The half-window thresholds still apply in the background, so delivered
output awaiting credit stays below half the window. Build/Run subscriptions
keep the 16 ms cadence while foreground; an explicitly hidden Build/Run
terminal moves to the same 250 ms background cadence and becomes visible again
at 16 ms. Small direct frames still reach the consumer synchronously. Both
maps scope credit and cancellation by Channel id, so
stale completions cannot release a replacement's credit or close its
subscription. Decode or delivery failure closes that subscription rather than
granting credit for unread bytes.

At capacity the dedicated batcher waits on a condition variable without
holding the sink or session-map lock. The existing 256-entry reader queue
then fills (at most 2 MiB in 8 KiB reads), backpressuring the OS PTY. There is
no new worker queue. Count one blocked batch (less than 40 KiB with current
batching thresholds) and the reader's current 8 KiB read separately. Payload
copies during IPC/body materialization may temporarily duplicate the 256 KiB
window; these bounds describe retained logical payload, not allocator traffic
or process RSS. Pre-subscription history retains its existing 4 MiB cap and
is replayed through the same credit window ahead of live bytes. Registration
can temporarily hold both the history and its filtered replay (up to 8 MiB);
the replay backing allocation can remain until replay completes. Reattach
continuity retains at most 128 KiB per sink; the mobile WebSocket fanout
history, TerminalWriter's budgets and xterm scrollback are additional,
independent storage.

Disposal and replacement clear frontend queued messages and consumer references
and close the old credit window, waking blocked senders. A Response reader is
owned and cancelled, including an in-progress read; legacy arrayBuffer-only
messages use a cancellation race. The active stream decoder has one additional
32 KiB scratch buffer. Teardown captures the original subscription promise,
so cleanup delayed by registration still targets its own Channel.

Each process batcher has a cancellation flag. Deliberate process teardown sets
that flag and wakes credit waits before joining the reader; obsolete queued
output from that killed incarnation is drained without entering the Channel.
This prevents repeated retries from retaining an old reader queue per attempt.
The subscription and its outstanding window survive. Process EOF does not
close it: the final batch drains when credit returns, and the persistent
terminal can receive output from the next process incarnation.

`TerminalWriter` (`src/components/Terminal/TerminalWriter.ts`) buffers output per node. An attached terminal in a foreground window keeps the visible-frame policy: bulk output is coalesced behind one `requestAnimationFrame`, and small interactive echoes may use the direct fast path. When the root carries `data-window-idle="true"`, an attached terminal instead flushes on the same 250 ms heartbeat (`HIDDEN_FLUSH_INTERVAL_MS`) as a detached terminal, so an unfocused window does not repaint at display rate. Removing the attribute requests a visible-frame flush for any attached backlog. `TerminalRegistry` reports DOM attach/detach with `setAttached`; detach never disposes the persistent xterm, but it changes only the output cadence. A detached agent terminal leaves the fast path and flushes on that heartbeat rather than at frame cadence. This application-level attachment state is separate from Chromium suspending `requestAnimationFrame` for a hidden window: the writer must still throttle a detached terminal while the app window remains visible. Reattach requests a visible-frame flush promptly when output is waiting.

The interactive fast path requires a payload of at most 2 KiB (`INTERACTIVE_FAST_PATH_BYTES`), no pending frame or backlog for the node, UTF-8 boundary safety (`isFastPathSafe`), and keyboard input recorded for that node within the last 250 ms (`INTERACTIVE_INPUT_WINDOW_MS`) through `recordInput`. `term.onData`, the win32-key path and clipboard paste call it, and Build/Run and mobile input record it too. A stream of payloads up to 2 KiB without recent input coalesces into one xterm write per frame; `tests/unit/terminal-writer-recent-input.test.ts` pins both the 52-byte echo and stream cases.

The writer carries four independent budgets. Bytes (`MAX_PENDING_BYTES`, 4 MiB) bound retained payload, chunk objects (`MAX_PENDING_CHUNKS`, 4096) bound the per-chunk headers a byte count cannot see, in-flight parses (`MAX_INFLIGHT_WRITES`, 4) bound what xterm has been handed but not yet parsed, and one flush payload (`MAX_FLUSH_BYTES`, 128 KiB) bounds a single parse unit so reattaching to a large backlog cannot become one monolithic parse. A remainder drains through xterm's completion callback; a non-completion-aware sink is re-armed explicitly so a partial flush cannot strand queued output. Eviction advances a head index and overwrites each dropped slot, so it is amortized constant-time and the discarded payload is released immediately; `slice` compaction keeps the backing array near twice the live window. The in-flight budget depends on xterm's parse-completion callback, so both registries register a completion-aware sink — a sink that ignores `done` cannot be budgeted and is therefore never deferred. While that cap is reached the writer holds its queue and does NOT re-arm: completion is the only wakeup, so a slow parse costs no polling and a finished burst costs no wakeup when nothing is waiting. The attached interactive fast path ignores the bulk budget in both directions — a keystroke echo is never deferred and never consumes a bulk slot. The budgets bound queued work only: they must never dispose a hidden persistent terminal or shrink scrollback.

Hidden output is ordered byte-for-byte. The writer deliberately does not discard synchronized-output redraw generations: the `ESC[?2026h`/`ESC[?2026l` markers synchronize presentation, but they do not prove that the contents are a complete replacement screen rather than incremental output that depends on earlier terminal state, rendition, modes or scrollback. The spinner stream that motivated issue #2967 is dominated by frames under 100 bytes, so coalescing a heartbeat-worth of frames into one xterm write removes the per-write parse amplification without guessing at terminal semantics. The only output loss in this path remains the explicit oldest-first eviction when the byte or chunk cap is already exhausted. `npm run bench:terminal-writer` measures append time, retained heap, queued chunks and in-flight depth against the real module; issue #2018 moved the paused-window case from ~11 s to ~65 ms for 200k lines and cut peak unparsed payloads from 200 to 4.

The browser mobile screen (`src/mobile/screens/TerminalScreen.tsx`) and the Android WebView bundle (`android/terminal/terminal.js`) register a completion-aware sink on their own writer, so a phone frame goes through the same budgets. The browser screen still disposes its xterm on unmount. That terminal is created for the visit and is not retained by `TerminalManager`, so disposing it does not blank a later visit. Unmount also unregisters the writer and releases the scroll listener.

Resizing an agent session with no registered process is a backend no-op success rather than an `Agent not running` error (issue #1645): a mounted pane for a suspended node has no PTY to resize at startup, and the forced post-spawn reconcile pushes the real size once a process exists. A registered process whose PTY master is already closed, or whose OS resize is refused, still errors, so live-PTY failures are not hidden. Terminal container resize is coalesced by the shared `TerminalResizeScheduler`, used by both agent and build/run registries. It waits for 200 ms without a size change before fitting, so pane dragging causes one PTY resize after the drag settles. A horizontal xterm resize reflows normal-buffer scrollback, and full-screen TUIs redraw for the final PTY size. Codex uses its fullscreen transcript mode rather than inline scrollback, avoiding a transcript clear and replay on width changes; history navigation belongs to Codex while it is running. Claude Code launches in its fullscreen renderer for the same reason: its inline renderer (`tui: "default"`) repaints on Windows with `ESC[H` and one `ESC[2K ESC[1B` per visible row and does not erase the display or the scrollback. Whatever an earlier frame pushed above the screen therefore stays in scrollback, and long turns, resizes and compaction stack repeated copies there. In a one-off investigation on 2026-12-17 (recordings not kept), a 181 KB Claude Code 2.1.351 inline session recorded through the bundled ConPTY contained no `ESC[2J` or `ESC[3J`, and replaying it into xterm 6 left 44 duplicated blocks in scrollback; a fullscreen recording of the same script left none. The same ConPTY forwards `ESC[2J ESC[3J` literally, and the frontend registers no erase-in-display handler, so the duplicates come from the renderer rather than from Buildmesh. `display_modes` on the harness descriptor declares the choice, `Provider::display_mode_args` maps it to `--settings {"tui":…}`, and the per-harness Settings default (`HarnessConfigValue.display_mode`) selects it from the live Settings value when a node spawns or resumes, including from a frozen Launch Configuration (`stored_inline_display_default_reaches_the_claude_launch`, `frozen_node_keeps_live_display_default`, `anthropic_resume_appends_resume_args`). On a WSL host launching the Windows CLI, `powershell_native_args` escapes the setting's double quotes for Windows PowerShell 5.1, which otherwise strips them (`interop_spawn_delivers_double_quotes_to_the_agent`). Keep DOM measurement on the next animation frame and do not restore per-observation or per-frame `fit()` calls.

A pane resize that is committed rather than dragged — the keyboard path on the agent grid's splitters (issue #2424) — reaches the same `persistAndFit` helper the drag reaches on mouseup, and it calls `terminalManager.fitAll()` when the resize commits. A resize must not dispose or remount a terminal to make it fit: `fitAll` re-measures the attached terminals and leaves the retained xterm instances in place.


The native transport probe is `node scripts/bench-pty-output.mjs 9237`, after
launching the dev profile with `scripts/run-dev.ps1 -Detach -CdpPort 9237`.
It bundles the production subscriber with an observation hook at the invoke
boundary, exercises both sink maps with deterministic raw frames, and holds
one body-read promise while the real producer fills its window. Its
`debug_pump_pty_output` command is compiled only for debug/dev-tools builds.
The output reports frame/payload depth, byte-order validation, throughput,
JavaScript heap/backing storage, and command-to-consumer latency around the
1 KiB boundary. Those timings exclude OS PTY and xterm rendering latency;
JavaScript heap measurements are not process RSS or allocator traffic.

Set `BUILDMESH_PTY_PROBE_PATTERN=small` for the audit-shaped flood: one held
2 KiB body followed by 20,000 distinct 512-byte frames. Set
`BUILDMESH_PTY_PROBE_FRAMES` to vary the total frame count (minimum 65). The default mixes
512-byte, 2 KiB, 32 KiB, three-byte and one-byte frames. For a baseline native
app with the same dev-only pump command backported, pass its commit as the
second positional argument; the probe then bundles that revision's subscriber.
Process memory samples report Windows working sets and private committed bytes
for the app and its WebView processes. Summed working sets can count shared
pages more than once; they are not unique RSS. The echo phase launches actual
Agent and Build/Run PowerShell PTYs with xterm answering terminal queries,
and measures input invoke to received echo, including OS PTY and batching but
excluding final display presentation.

The regression guard for the production reader → Channel → WebView path is
the native scenario in `tests/e2e/agent-output.spec.ts` (issue #2894). It
spawns the dev-tools release exe on an isolated profile with a CDP port,
selects a plain-Terminal node in the real window so the frontend
auto-spawns PowerShell and subscribes the binary Channel, makes that shell
emit a unique marker, and asserts the marker as its own line in the
selected node's xterm buffer via `window.__terminalManager`. Process logs
are diagnostics on failure, never the pass signal: suppressing
`sink.send_owned` in the reader's batch closure still spawns and starts the
reader, but the buffer assertion must fail. Build the exe with
`npx tauri build --features dev-tools --no-bundle`, then run the spec. The
Claude Code reader-lifetime check remains its own scenario in the same
spec.
