# Diagnostics: the resource sampler, the DevTools port, the capture, and the renderer health line

Status: current

## What this area owns

`src-tauri/src/diagnostics/` owns the resource sampler that runs with the app,
the size-bounded logs, and the **opt-in DevTools (CDP) port** the hub window can
open. `scripts/diag-capture.mjs` owns the capture that reads that port.
`src/lib/diagnostics/` owns the **renderer health line** — the always-on record
of what the WebView was doing.

These answer different questions, and a slow hub usually needs more than one:

- the **sampler** records native resource use and activity, including memory,
  thread CPU, WebView2 CPU, the PTY queue and the SQLite reader pool, in
  `logs/diagnostics.log`;
- the **capture** answers "what is the renderer doing?" — the compositor
  trace, the layer and animation state, the heap, the frame gaps — from
  inside the WebView, where a reload would have destroyed it;
- the **renderer health line** answers "what was the renderer doing, ten
  seconds ago?" — always, with no port open and no capture to run.

## The native sample

The native sampler writes a `DIAG` line about every five seconds by default.
On Windows it takes one Toolhelp process snapshot per sample and enumerates
threads only in Buildmesh and its WebView2 renderers.
CPU percentages use the measured interval. A value of 100 represents one
fully occupied logical CPU, so process totals and grouped threads can exceed
100. A new or unreadable counter is reported as `na`.

The sampler walks target threads with `NtGetNextThread`. It compares each
process and thread with its previous creation time before calculating a
delta, so a recycled Windows ID starts a new baseline. The WebView2 query
uses the descendant's `--type` argument and retains only its classified
process type. A reader that delays native log rotation can keep reading the
active file while the sampler appends and retries.

| Field | What it records |
|---|---|
| `thread_cpu` | Five busiest native threads or groups, with interval CPU percentage and total kernel plus user CPU seconds. Named threads include their thread ID. Unnamed threads share one entry. |
| `webview_cpu` | Each live WebView2 descendant's process type, PID, CPU percentage and working set in MiB. Renderer entries also carry `Compositor` and `CrRendererMain` CPU percentages. |
| `child_kinds` | Descendant counts for Git, PTY hosts, shells, known agent CLI executables, WebView2 and other executables. Windows can see a WSL launcher without seeing the Linux processes behind it. |
| `circuit_worker` | Three separate rates: `passes_ps` counts completed worker passes, `admitted_wakes_ps` counts consumed external admissions that woke or were taken by the worker (multiple submitted requests can coalesce into one admission), and `self_work_ps` counts records of work produced by the worker itself, such as completed background jobs. Self-work records are not passes or wake admissions. |

When the sampler starts it writes a `DIAG session_start` record. A new log
generation begins with that record or a `DIAG build_stamp` record written at
rotation.
Both carry the full Git commit, Git describe string, Cargo package version,
build timestamp in Unix seconds, active WebView2 runtime version, startup
display scale, sample interval, and process ID. After an upgrade, earlier records in an
existing log retain their own session marker.

## Crash and hang records

- On Windows, `buildmesh.log` records `WebView2 ProcessFailed` from the main
  WebView2 instance, with the event kind, reason, exit code and process
  description. Each event increments the session's `webview2_failures` total
  in `diagnostics.log`. WebView2 can report an unresponsive renderer more than
  once while it remains unresponsive.
- The main renderer schedules heartbeats on a five-second timer and on
  visibility changes. If a visible renderer goes more than 15 seconds
  without a heartbeat, an independent native thread writes one
  `UI hang: renderer heartbeat timed out` record to `buildmesh.log`. A
  successful heartbeat rearms the monitor. On Windows, the thread reads
  visibility and minimization from the native window. Other platforms use
  the last document visibility. Monitoring starts after the first heartbeat.
- The hang record includes the last received `RENDER_DIAG` line and up to 16
  command names that were in flight at the last heartbeat. That snapshot
  carries command names only. The two records and the panic logs include
  `git_sha`. Set `BUILDMESH_DIAG=0` to disable WebView2 process and heartbeat
  monitoring.

The WebView2 subscription and its callback run on the controller's GUI
thread. WebView2 retains the callback, which captures no app or controller
handle. The kind comes from the base event interface, and each extra field
is read independently when the extended interface is available.

The heartbeat monitor reads the Windows window state without dispatching
work to that thread. A long gap in the monitor's own checks starts a fresh
grace period for cases like system suspend. The renderer health line is
already scrubbed and bounded when the frontend log bridge passes it to the
monitor.

For a real-runtime check, launch an isolated dev profile with a DevTools
port. Leave its window visible and wait for a line in
`renderer-diagnostics.log`. Run the following in that window's DevTools
console and look for one new hang record in the dev profile's
`logs/buildmesh.log`.

```js
const end = performance.now() + 20_000;
while (performance.now() < end) {}
```

On a fresh dev launch, end the renderer process belonging to that WebView2
instance. Check for one `kind=RenderProcessExited` record and a one-count
increase in `webview2_failures` on the next `DIAG` sample.

To capture native crash dumps, follow the
[Windows minidump setup](../troubleshooting.md#capture-a-native-crash-dump-on-windows)
with `-Dev`. After an unhandled native crash in that dev profile, look for
`buildmesh-dev.exe.<pid>.dmp` under `%LOCALAPPDATA%\CrashDumps`. Match the PID
to `DIAG session_start` or the `WATCHDOG` exit record for the build stamp.

## IPC traffic and slow operations

The native sampler adds a `DIAG ipc` line to `logs/diagnostics.log` every 60
seconds. `by_count` and `by_total_time` each show up to ten commands. Each
entry includes completed calls, errors, p50/p99/max round-trip latency, total
time, and request and response payload bytes. The desktop renderer sends a
batch of numeric counters every ten seconds. Requests and responses are
measured as UTF-8 JSON or raw binary payloads, excluding transport overhead.
Percentiles use nearest rank over 1 ms buckets through 512 ms and power-of-two
buckets thereafter. Maximum and total latency use the observed times.

Payload bytes are sampled, not measured on every call (issue #3136): the
renderer measures them on the first call per command and then every 16th
call, counting UTF-8 bytes in place instead of encoding a throwaway buffer.
Each ten-second batch scales the sampled bytes by its call-to-sample ratio,
so `req_bytes` and `resp_bytes` stay totals in the same units as before
rather than sampled subtotals. A ten-second window in which a command was
never sampled reports zero bytes for it, and a low-rate command's byte
totals are estimates with that lumpiness; measuring every call would
re-serialise each request and response on the renderer main thread only to
count its bytes.

`events_by_count` shows up to ten native Tauri event names with emit counts and
serialized payload bytes. One emit counts once even if multiple windows
receive it. Command metrics cover the typed `_invoke` transport and event
metrics cover Buildmesh's native Tauri emitter. `BUILDMESH_DIAG=0` turns off
the native IPC summaries along with the resource sampler.

The same line separates the round trip into phase histograms:

| Field | Boundary measured |
|---|---|
| `backend_inbound` | Renderer send timestamp to the native invoke handler. This includes renderer-side pre-send queueing and inbound transport. |
| `command_dispatch` | Time spent inside Tauri's command dispatcher. For a synchronous command this is the command body; for an async command it is normally only future construction and scheduling. |
| `blocking_queue` / `blocking_execute` | Time a Git-lane or control-lane offload spent waiting for a worker, then running. Names are prefixed with `git:` or `control:`. |
| `renderer_delivery` | Renderer invoke start to the start of the success/error callback. This is the transport-plus-backend delivery latency seen by that invocation. |
| `renderer_callback` | Time spent executing Tauri's success/error callback itself. |
| `renderer_post_callback` | Time after that callback before the `_invoke` promise continuation ran. This exposes renderer task-queue starvation separately from backend work. |

These are windowed histograms, not a distributed trace join for one call. Read
them together: a high `blocking_queue` with low `blocking_execute` means worker
admission is the bottleneck; high `backend_inbound` or `renderer_delivery` with
low backend phases points at IPC transport or synchronous dispatch; high
`renderer_post_callback` points at renderer scheduling after the response has
already arrived.

The control-plane budget for `renderer_heartbeat`,
`acknowledge_pty_output`, and the terminal keystroke path is p99 below 250 ms
while expensive Git work is saturated. Two workloads cover different parts of
that contract.

`blocking::lane_tests::expensive_git_work_cannot_starve_control_plane_offloads`
is the deterministic regression at the offload boundary. It admits 520
Git-shaped blocking tasks, holds them, then exercises the acknowledgement,
heartbeat, and keystroke fast-path components. Run it from `src-tauri` with
`cargo test --lib blocking::lane_tests::expensive_git_work_cannot_starve_control_plane_offloads -- --nocapture`.
This test is deliberately not a WebView transport test. With the lane split
restored to the old shared-pool shape, it fails at the 250 ms control-plane
timeout; with the control lane it passes in about a quarter of a second, most
of which is the saturation-detection window.

`scripts/probe-ipc-control-plane.mjs` is the real-runtime workload. Start an
isolated dev profile with a DevTools port and run
`node scripts/probe-ipc-control-plane.mjs 9237` from the repository root. The
probe creates and cleans up a temporary mesh and terminal node on the current
repository, starts 520 production `get_git_status` invocations against that
repository, and samples the production heartbeat, terminal acknowledgement,
and keystroke commands. It sends the same diagnostic trace headers as the
typed frontend transport, so backend inbound, dispatch, Git queue/execute,
and control queue/execute histograms are populated. Ordinary foreground app
traffic in the same window populates the renderer-side histograms. Keep the
app running until the next `DIAG ipc` line after the probe finishes, then
inspect that line and check `logs/buildmesh.log` for renderer heartbeat
timeouts. The probe itself asserts that the sampled control-plane commands
stay below 250 ms and that the Git burst has no invocation errors.

Look for `slow operation` WARN lines in `logs/buildmesh.log`. A slow
operation can log once per call site every 60 seconds. The warning records
the elapsed time and the caller or operation context.

| Operation | Warns above |
|---|---:|
| SQLite reader lease, from grant to return | 100 ms |
| Git subprocess | 2 s |
| IPC round trip, rate-limited per command | 250 ms |
| Queued PTY input, measured at dequeue or on a sampler tick while stalled | 500 ms |

The `git_timeouts` field on the regular `DIAG` line counts deadline hits for
Git subprocesses. Look for `Git subprocess deadline exceeded` in
`logs/buildmesh.log` to identify the operation and its `timeout_ms` budget.
The operation value comes from a fixed list such as `fetch`, `pull`, and
`fetch_prune`. The runner uses temporary files for Git output, so a fetch that
reports many tags can finish without waiting for a pipe reader.

The tracing sink passes the first ten identical records at a call site within
a 60-second window. It then counts suppressed copies and writes one summary
with the message, repeat count, and elapsed time. The summary also flushes
when a burst goes idle or the app exits normally. The regular `DIAG` line's
`log_bytes_per_min` field uses actual bytes written to `buildmesh.log` over
the last sample interval, scaled to a minute. It includes repeat summaries
and tracks writes across rotation.

## The opt-in DevTools port

Some of the decisive data only exists inside the WebView: the compositor's
trace categories, the layer tree, the animation state, the heap. That data is
reachable only through the Chrome DevTools Protocol, and only when WebView2
was started with a debugging port. Without a port, the only remedy —
reloading the window — destroys the evidence.

The port is therefore an **opt-in startup switch**, off by default:

- **Settings → General → Diagnostics** holds the port. It is stored on
  `AppPreferences::diag_cdp_port` (`src-tauri/src/preferences/model.rs`), and
  `commands::preferences::set_app_diag_cdp_port` is the one command that
  writes it.
- The port is read when the **window is created**, so a change takes effect
  on the next launch. The settings row says which port is *open* and which
  port is *asked for*, because those differ until the app restarts.
- While the port is open, `DevtoolsPortMark` shows a mark in the title bar
  whose tooltip says so and which opens Settings: any program on this
  computer can attach to the window and drive it.
  Chromium binds the DevTools endpoint to `127.0.0.1`, so the port is not
  reachable from the network.
- A debug or `dev-tools` build may also take the port from
  `BUILDMESH_DIAG_CDP_PORT`. A **shipped release build does not compile that
  read**: a user launch is not steerable by a variable it inherited, the same
  rule as `BUILDMESH_PROFILE_DIR` and `BUILDMESH_PORT_OFFSET`. The preference
  is the shipped opt-in.

### Why the environment variable, and not a window builder

WebView2 reads `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` when it creates the
browser environment. Tauri creates the config window — and with it that
environment — on the event loop's first `Ready` event, and it does so
**before** it runs the `setup` hook. A port resolved in `setup` would name a
port that no process would be listening on.

So the port is resolved in `lib.rs` between `Builder::build` and `App::run`,
which is the last point that is still before the window exists:
`diagnostics::cdp::apply_startup_port`. The preference is read straight off
disk for that one field (`preferences::storage::read_for_startup`), because
the preferences store is not installed until `setup`.

The repository already used this lever before the setting existed:
`scripts/run-dev.ps1 -CdpPort` sets the same variable, and
`scripts/ui-shot.mjs` attaches to the real dev-profile window over it.

### The rules that decide the port

`diagnostics::cdp::resolve` is a pure function, so the rules are testable
without a process environment:

1. A launcher that already put a port in the browser arguments keeps it. Two
   `--remote-debugging-port` arguments in one string would leave Chromium
   using the first one, so the *effective* port has to be the one that is
   already there — and the UI must not claim a different number.
2. `BUILDMESH_DIAG_CDP_PORT` wins over the preference: it is the more
   specific act for this launch.
3. The preference is the shipped opt-in.
4. With no port at all, **no argument is added** to the browser arguments. That
   is the "preference off, no port is open" case, and it is asserted on the
   arguments themselves in `src-tauri/src/diagnostics/cdp_tests.rs`.

## `npm run diag:capture`

The capture attaches to a running hub over CDP and writes a timestamped
bundle:

```powershell
npm run diag:capture                    # the stable hub
npm run diag:capture -- --dev           # the dev profile (port 9223)
npm run diag:capture -- --port 9222     # a specific port
npm run diag:capture -- --out .tmp/diag # where the bundle lands
npm run diag:capture -- --seconds 10    # a longer trace
```

The port the script uses is the hub's, not the script's: an explicit
`--port`, else the port the profile's own preference asks for, else the
profile's default (9222 for the stable hub, 9223 for the dev profile).

### Run the capture BEFORE any reload

A reload clears the state the capture is about — the layer tree, the
animation state, the frame gaps, the heap profile. **When the UI is slow,
capture first and reload afterwards** (if at all). The bundle is the
evidence; a reloaded window is not.

### What the bundle contains

| File | What it is |
|---|---|
| `trace-events-*.json` | the raw CDP trace events (5 s by default), streamed into bounded chunks that are each valid JSON arrays |
| `trace-manifest.json` | the trace format version, capture start/end, process versions, selected categories, chunk and truncation/drop accounting, and the partial-failure marker |
| `summary.json` | the machine-readable summary: compositor self time per event name, the page probe, the build stamp, and the trace artifact manifest |
| `README.md` | the same content, readable |
| `renderer.log` | the latest renderer (frontend) lines from `buildmesh.log` |
| `diag.log` | the latest `DIAG` lines from `diagnostics.log` |

The raw trace is the big one — five seconds of a busy compositor is tens of
megabytes of JSON. It is the evidence, so it stays; the writer streams it as
the CDP batches arrive rather than serializing the whole trace in one string.
A chunk rolls over at 64 MiB, a single event at 1 MiB, and a single string at
65,536 characters. An overlong string is shortened in place and carries a
textual `…[truncated N chars]` suffix. When the whole event still exceeds the
event bound, the writer keeps its primitive trace identity, replaces its
payload with a structured `args.buildmeshDiagCapture` truncation marker, and
leaves the chunk valid instead of breaking the capture.
When the folder is too big to hand over, `summary.json` and `README.md`
carry the findings on their own.

`trace-manifest.json` is written before tracing starts with
`partial: true`, then atomically replaced at the end. A capture that is
interrupted after a clean shutdown of the writer keeps the events already
written, closes the current chunk as valid JSON, and records the failure in
`errors` and `partialReason`. Readers that do not recognize the manifest's
`format`/`formatVersion` must reject it explicitly rather than treating a
chunked v2 bundle as the former single-file array.

The trace uses the DevTools Performance panel's own categories — `cc`,
`viz`, `benchmark`, `toplevel`, `blink`, `animation`, `gpu` and the
`disabled-by-default-cc.debug*` / `disabled-by-default-devtools.timeline*`
families — which is why the panel shows a single `RunTask` where the trace
names the compositor steps it records.

The **compositor summary** reports one row per event name: the count, the
inclusive duration, and the **self time** (the duration minus the work
nested inside it). Self time is the number that names the step that actually
burned the time; a total-duration ranking would put the frame wrapper above
the steps it contains. The two events the acceptance names —
`Scheduler::BeginImplFrame` and `TileManager::PrepareTiles` — are the ones a
capture that missed the compositor will not have, and the script reports
them as missing when they are absent.

The **page probe** reads what the page says about itself: DOM size, the
running animations, the canvases, the JS heap (`performance.memory`), the
frame gaps (the time between animation frames, sampled after the trace so
the measurement does not disturb it), and the idle-gate state
(`data-window-idle` on the root element — see
[the idle animation gate](probe-ui.md)). The build stamp is the
`git_sha` from the most recent `DIAG session_start` or `DIAG build_stamp`
line, so the bundle names the build that produced it.

### Verifying a capture

The capture needs a real window with the port open, so it is not a unit
test. The parts that can be tested are tested: the trace summary, streaming
artifact chunking, event bounds, interruption markers, manifest validation,
the option resolution, the build stamp and the page picker in
`tests/unit/diag-capture.test.ts`; the port resolution rules in
`src-tauri/src/diagnostics/cdp_tests.rs`; and the command's wire shape in
`src-tauri/src/commands/devtools_tests.rs`.

For a real capture, start the dev profile with a port
(`scripts\run-dev.ps1 -Detach -CdpPort 9223`), run `npm run diag:capture --
--dev`, and read the bundle's `README.md` — the compositor summary must name
`Scheduler::BeginImplFrame` and `TileManager::PrepareTiles`.


## Ranked diagnostics report

`npm run diag:report -- --profile hub --since 24h` scans retained
`diagnostics.log`, `renderer-diagnostics.log`, `buildmesh.log`, and their
numbered rotations. It reads the Circuit ledger in `buildmesh.db` using a
read-only SQLite connection. `hub` is the default. `dev` checks
`BUILDMESH_PROFILE_DIR`, the worktree's launcher record, then the standard dev
profile. `--profile-dir PATH` overrides profile discovery. `--at` sets the end
of the lookback for a saved log and database snapshot. With a live database,
the command reads its current state. `--since` applies to the logs, so an
ongoing Circuit problem can begin before the log lookback.

Use `--help` to see the options and threshold keys. For example, save the
following JSON in a file and pass it with `--thresholds PATH` to raise the
checkout rate threshold while keeping the other defaults.

```json
{"poolCheckoutsPerSecond": 500}
```

Use `--json PATH` to write the same ranked results to a new file, or
`--json -` with `npm run --silent` for machine-readable stdout. Missing input
files and database read errors are reported in `warnings` and in the text
output's stderr. A fresh profile may have no data yet, and older log evidence
may have rotated out. A read of a live profile can overlap log rotation. Rerun
if the report warns that a generation moved.

| Signal | Default | What the report measures |
| --- | --- | --- |
| Renderer keyboard delay | p90 above 50 ms for over 10 min | Highest sampled input-delay p90 in a sustained stretch. Renderer reloads, missing keyboard measurements, and gaps over 30 s end a stretch. |
| Renderer Compositor CPU | Above 50% for over 10 min | Busiest renderer `Compositor` thread share from `webview_cpu` in sustained native samples. Sampling gaps, restarts, and missing values end a stretch. |
| Native thread CPU | Above 50% for over 30 min | Busiest named threads from `thread_cpu` in sustained native samples. The unnamed aggregate is ignored; a missing or lower sample ends a stretch. |
| DB pool checkouts | Above 200/s for over 10 min | Checkout counter differences divided by measured wall-clock seconds. A restart, counter reset, or sampling gap ends a stretch. |
| DB reader lease p99 | Above 100 ms | Recent p99 from `lease_p99_ms`, computed over the last 1,024 completed reader leases. A run of consecutive samples above the threshold forms one finding. |
| Child-process growth | Above 10 extra processes for over 1 h | Per kind from `child_kinds`, measured above its lowest count since the `pty` session count last changed. A new PTY session resets the baseline. |
| Log growth and repeats | Above 1 MB/min or 1,000 repeats/hour | Peak bytes in a rolling minute and peak occurrences of the same message in a rolling hour, including numbered rotations. Continuation lines contribute to byte counts. |
| Mesh background sync | Over 10 failure records | Counts by mesh and logged reason. Permanent backoff can suppress retry records, so the count is a lower bound. |
| Git subprocess timeouts | Over 5 in 5 min | Positive changes in the cumulative `git_timeouts` counter. |
| Stalled Circuit runs | Over 24 h | Running runs grouped by mesh. The age is measured from the newest run update, step transition, step start, or step completion. |
| Capacity-held Circuit runs | Over 1 h | Pending runs with capacity wait history. For older data, the report uses a matching retained admission-hold log line. |
| WebView and renderer incidents | One record | Explicit `ProcessFailed` and UI hang records when present, and the renderer visibility recovery trigger. |
| Native DIAG gaps and restarts | Over 30 s, or three configured sample intervals if longer | Gaps between observations in a session. A gap after the final DIAG sample requires evidence of later app activity. Subsequent session markers or a reset uptime indicate restarts. |

The ranking puts user-visible renderer incidents first, followed by stalled
Circuit runs, repeated mesh sync failures, repeated messages, capacity waits,
resource pressure, log growth, timeout bursts, and sampler interruptions.
Findings within a check are ordered by measured value. For rolling and
sustained checks, the dates describe the reported peak window or stretch.

Older log lines that predate the `webview_cpu`, `thread_cpu`, `child_kinds`, or
`lease_p99_ms` fields are skipped by those checks without a warning.

See the [agent cleanup loop](../agents/diagnostics.md) for using the ranked list.

## Renderer compositor recovery

Issue #2830 is the long-session typing lag in which the WebView2 renderer's
`Compositor` thread approaches one core while the JavaScript main thread is
mostly idle. The upstream cause identified in Chromium issue 582381751 is a
`cc::FrameSorter` stall: after one frame result is missing or more than 300
frames late, sorted frames stop being emitted, terminated animation/canvas
frame trackers stop being removed, and later compositor frames walk that
growing tracker list. The state is inside the page's renderer, which is
why a reload clears it and why pausing the animations that exist *now* does
not remove the trackers accumulated earlier.

Buildmesh ships inside the WebView2 runtime rather than patching it, so the
shipped mitigation is a bounded recovery cycle. `reset_renderer_frame_pipeline`
(`src-tauri/src/commands/diagnostics.rs`) calls WebView2
`ICoreWebView2Controller::SetIsVisible(false)` and then restores it. That is
the visibility transition that reaches Chromium `LayerTreeHostImpl::SetVisible`
and resets the frame sorter. It is deliberately **not** a reload: the document,
agent PTYs, terminal scrollback and in-flight user work survive. If restoring
visibility fails, the backend keeps retrying with backoff independently of
further input; a hidden window does not produce the interaction evidence that
started recovery.

The recovery is evidence-gated in `src/lib/diagnostics/rendererRecovery.ts`.
The renderer health sampler already splits an interaction into input delay,
application processing time and presentation delay. Recovery requires two
consecutive ten-second windows in which keyboard or pointer interactions show
the compositor shape — input and presentation are expensive while the
application's own handlers remain cheap — then no more than one cycle per ten
minutes. Windows without interactions do not reset the evidence streak: idle
time is not evidence that the renderer recovered. Slow application handlers do
not trigger it, because blanking the WebView would conceal application-code
evidence without repairing it.

Typing waits on the JavaScript main thread rather than the compositor, so a
session can carry the accumulated cost for hours without any input showing
it (issue #3152). A second trigger therefore uses measured cost. The
diagnostics sampler publishes the busiest renderer `Compositor` thread's CPU
share from each sample. `renderer_heartbeat` returns it as `CompositorLoad`
(`percent`, `ageMs`, `windowMs`) while the sample is no older than 15
seconds or three sampler intervals, whichever is longer; otherwise, and on
platforms without the per-thread sampler, it returns `null`. The page counts
each sample once: the visibility changes of a cycle send extra heartbeats that
return the same sample again. Six consecutive samples at or above 25% of a core
arm the trigger, and a low or missing sample restarts the streak.

The cycle runs only while the user is not interacting: the window is
unfocused, or 30 seconds have passed without a keydown, pointerdown or wheel
event. A hidden page waits instead: it produces no compositor frames, so the
cost is paused, and a cycle on a hidden page has not been measured. The compositor trigger runs at most once per 30 minutes, and only after
the ten-minute cooldown of the previous cycle of either kind;
`observeCompositorLoad` checks both. A fresh page measures well under 10%
while streaming. A cycle on an accumulated page measured 3.37 ms → 0.03 ms per
frame, with the renderer process going from 86% to 17% of a core.

Each cycle records its own before and after in `buildmesh.log`, which is kept
for weeks, unlike the renderer health file, which rotates within days. The
trigger line carries the keyboard and pointer statistics of every evidence
window (`w1_kb=`, `w1_ptr=`, `w2_kb=`, ...), in the same block format as
`ev_kb=` on the health line. The sampler window that is open when the cycle
completes began at the trigger, so it can hold interactions and late event
timings from before the reset; it is skipped. The next window with any
interaction is logged once as
`first interactive window after visibility cycle lag=yes|no ev_kb=... ev_ptr=...`.
`lag=no` with a keyboard `p50` of a few milliseconds is the evidence that the
reset repaired that session; `lag=yes` means the visibility transition did not
clear the stall. The input trigger line carries `trigger=input`; the
compositor trigger writes
`compositor load persisted; cycling WebView visibility trigger=compositor idle=<reason> threshold_pct=25 compositor_pct=<samples>`.
After a completed cycle of either kind, the first sample whose whole window
starts after completion is logged as
`compositor share after visibility cycle pct=...`. A sample whose window
overlaps the cycle is not logged, because part of it measured the page before
the reset. A failed cycle writes no outcome line. `npm run diag:report`
counts either trigger line as the renderer recovery incident; its evidence column
is cut at 480 characters, so read the second window's statistics from
`buildmesh.log`.

The cycle is visible as a brief blanking of the interface. If you are
investigating a slow session, capture first (`npm run diag:capture`) unless
typing is already unusable: the recovery is the point where the compositor
state is destroyed, just as a reload is.

## The renderer health line

The renderer health line is a passive, always-on record of what the
Buildmesh **WebView** was doing: how long a keystroke waited to be
processed, how long the main thread was blocked, how big the page had grown,
and what the user was doing while it happened. It is written once every ten
seconds and lands in its own bounded, rotating file.

### Why it exists

The native process has an always-on resource timeline
(`logs/diagnostics.log`). The WebView — where the interface actually runs —
had none. In the session that produced this feature, typing lagged for days:
a keystroke delay median around 65 ms and frame gaps up to 183 ms, with
nothing recording it. Diagnosing it took hand-run console probes, and the
reload that fixed it destroyed the evidence.

The renderer line closes that gap. It is the record that survives the
reload.

### Where the line goes

| | |
|---|---|
| File | `logs/renderer-diagnostics.log`, beside `logs/diagnostics.log` |
| Size | One structured line every 10 seconds |
| Rotation | 8 MiB per file, one rotated generation kept |
| Kill switch | `BUILDMESH_DIAG=0` — the line is dropped, not redirected |

The line travels through the ordinary frontend log bridge
(`src/lib/frontendLog.ts` → the `log_frontend` Tauri command). The native
side recognises the `RENDER_DIAG` prefix and writes the line into the
renderer sink instead of the main log, so the renderer timeline can be handed
back on its own.

If the renderer sink cannot be opened — an unwritable log directory, say —
the line falls back to the main log rather than being lost. The one case
where it is dropped is the kill switch: a user who turned diagnostics off
should not get a line every ten seconds in the main log either.

Read the file with any text editor, or scan it with `grep`:

```powershell
Select-String -Path "$env:LOCALAPPDATA\com.alond.buildmesh\logs\renderer-diagnostics.log" -Pattern 'RENDER_DIAG'
```

### The line format

One line per sample, `key=value` fields, a stable `RENDER_DIAG` prefix.

```
RENDER_DIAG age_ms=10000 time_origin=1699999990000 vis=visible focus=1 idle=0 dom=1234 anim=running:12/paused:3/finished:0/idle:0/pending:0 anim_age_ms=0 heap_mb=45 term=3 webgl=1 ev_kb=n:2/p50:10/p90:30/max:30/proc_p50:2/proc_p90:5/proc_max:5/pres_p50:5/pres_p90:8/pres_max:8 ev_ptr=n:1/p50:5/p90:5/max:5/proc_p50:3/proc_p90:3/proc_max:3/pres_p50:8/pres_p90:8/pres_max:8 echo=n:1/p50:40/p90:40/max:40 echo_harness=devin lf=n:1/total_ms:210/max_ms:210 act=view_switch:1/terminal_attach:2/terminal_detach:0/webgl_eviction:0/node_status:0/dialog:0/toast:0/focus_change:0 ipc=circuit-run-updated:3,agent-lifecycle:2,git-changed:1,node-created:1 cost_ms=0.12 lf_src=http://localhost:1420/src/busy.ts lf_invoker=BUTTON#onClick
```

Numeric blocks use `label:value` pairs separated by `/`, the same convention
the native `DIAG` line uses. Two fields differ because their value is free
text rather than a number: `ipc=` separates its event names with `,`, and
the script attribution is a top-level field (`lf_src=`, `lf_invoker=`)
because a script URL contains `/` and would otherwise be indistinguishable
from the field separator.

| Field | Meaning |
|---|---|
| `age_ms` | Milliseconds since the document started. A reload shows up here as a reset. |
| `time_origin` | `performance.timeOrigin` — the epoch milliseconds the document began at. |
| `vis` | `document.visibilityState`. |
| `focus` | Whether the OS window has focus. |
| `idle` | Whether the idle animation gate is closed. |
| `dom` | Elements in the document. |
| `anim` | Live animations by `playState`: `running`, `paused`, `finished`, `idle`, `pending`. |
| `anim_age_ms` | How old the animation census is. The census runs on its own slower cadence — see [Cost](#the-animation-census-is-on-its-own-cadence). |
| `heap_mb` | `performance.memory.usedJSHeapSize`, or `off` where the browser does not expose it. |
| `term` | Terminals currently attached to a DOM container. |
| `webgl` | Live WebGL renderers. |
| `ev_kb` | Keyboard interaction latency: count, input-delay p50/p90/max, processing-time p50/p90/max, presentation-delay p50/p90/max. |
| `ev_ptr` | The same, for pointer interactions. |
| `echo` | Terminal keystroke-to-first-output latency: count, p50/p90/max. |
| `echo_harness` | Harness/profile id of the terminal node with the most printable keys in the window. |
| `lf` | Long frames: count, total duration, longest single frame. |
| `lf_src`, `lf_invoker` | The script that occupied the longest frame, and what called it. |
| `act` | Activity counters since the previous line. |
| `ipc` | The five busiest IPC event names since the previous line, and their counts. |
| `cost_ms` | What this sample's own main-thread work cost. |

The three latency numbers per interaction kind are the three halves of the
same event: `processingStart - startTime` (how long the event waited before
the app touched it), `processingEnd - processingStart` (how long the handler
ran), and `startTime + duration - processingEnd` (how long before the frame
reached the screen).

Terminal echo latency is deliberately separate from Event Timing. A
printable one-character write starts the clock for its node; the first PTY
output message for that node completes it, and output more than one second
later is ignored. The field carries no key contents or node ids — only
latency statistics and the busiest node's harness/profile id. Unrelated
agent output can therefore look like an echo, but the figure is the low-cost
signal that answers whether typing is being echoed promptly.

Input delay and processing time are exact. **Presentation delay is
approximate**: Chromium rounds an Event Timing entry's `duration` to the
nearest 8 ms, so the presentation figure carries up to ±4 ms of error. That
is enough to see "the frame was late" and not enough to measure a 2 ms
regression — the long-frame figures are the precise ones.

Percentiles are **nearest-rank** — the value actually observed at that rank,
not an interpolation between two observations. A 200 ms busy loop shows up
as `lf=n:1/max_ms:200` with the script that ran it named in `lf_src`.

### What Event Timing does and does not report

Event Timing reports an interaction only when its total duration exceeds the
observer's `durationThreshold`, and **Chromium's floor for that threshold is
16 ms** — the API will not go lower. A keystroke the app handled in under
16 ms is therefore never reported at all.

That decides what a zero means, so it is worth stating plainly:

* `ev_kb=n:0` across a session of fast typing means **nothing was slow**,
  not that the observer was broken.
* A non-zero count means at least one interaction was slower than 16 ms —
  which is the pathology this line exists to catch (issue #2830 measured a
  65 ms median keystroke delay).

The same floor applies to the pointer split.

### What is counted, and where

The sampler's collection lives in `src/lib/diagnostics/rendererHealth.ts`.
The counters it reads are owned by the module that knows the fact:

| Counter | Owner | Commit point |
|---|---|---|
| View switches | `src/stores/uiStore.ts` | `setViewMode`, after its idempotency check |
| Terminal attach / detach | `src/components/Terminal/TerminalRegistry.ts`, `BuildRunTerminalRegistry.ts` | the DOM attach and detach paths |
| WebGL pool evictions | `src/components/Terminal/WebglRendererPool.ts` | the pool's eviction loop |
| Node status transitions | `src/stores/agentNodeStore.ts` | `patchAgentNode`, when the patch carries a status |
| Dialogs opened | `src/components/shared/Modal.tsx` | the mount effect — mounting *is* the open |
| Toasts opened | `src/stores/toastStore.ts` | `addToast`, for a toast that is shown rather than only recorded |
| IPC events received | `src/lib/tauri/eventListen.ts` | the one `listen` wrapper, counting each delivered event |
| Terminal echo keys/output | `src/lib/diagnostics/terminalEchoLatency.ts`, fed by `src/components/Terminal/TerminalRegistry.ts` | printable one-character terminal writes and the first output message for the node |
| Window focus changes | `src/lib/diagnostics/rendererHealth.ts` | the OS focus subscription, counting transitions only |

Two rules the counters follow:

* **A counter is not a store field.** They live in
  `src/lib/diagnostics/rendererHealthCounters.ts` as module-level numbers. A
  store write notifies subscribers, so counting a view switch inside a store
  would wake every consumer of that store for a fact none of them reads.
* **A gauge is a provider, not an import.** The sampler reads "how many
  terminals are attached" through a function the owning module registers. The
  dependency points from the sampler to the owner, never the other way.

### Cost

The sampler is passive: it installs `PerformanceObserver`s and lets the
browser push entries into it. There is **no `requestAnimationFrame` loop**
and no per-frame work. The only timer is a single `setTimeout` that fires
once per window to write the line and re-arm itself.

The one unavoidable main-thread cost is reading the page's own size — the
DOM element count, the animation list and the JS heap — because those facts
exist only on the main thread. The line reports what that cost
(`cost_ms`), so the budget can be checked from the log rather than taken on
trust.

#### The animation census is on its own cadence

A Chrome trace of the sampler ticking on its ten-second cadence measured the
individual reads at these costs (median, cold — a tick that runs once every
ten seconds never gets optimised by the JIT):

| Read | Cost |
|---|---|
| `document.getAnimations()` | ~0.47 ms |
| `document.getElementsByTagName('*').length` | ~0.02 ms |
| `performance.memory.usedJSHeapSize` | ~0.04 ms |
| `document.visibilityState`, `hasFocus()` | ~0.01 ms |

Reading the animation list on every window would put the sampler over the
0.5 ms budget the issue sets, so the census runs **once a minute** and the
line reports how old it is in `anim_age_ms`. Six windows of amortisation put
the census at ~0.08 ms per window, and a run of animations still shows up
within a minute.

The animation figures are therefore *not* contemporaneous with the rest of
the line. `anim_age_ms` says so explicitly; a reader must not treat a stale
`anim=` as the state at the moment the line was written.

`cost_ms` is measured with `performance.now()`, which a WebView coarsens to
100 µs, so the figure is quantised to a tenth of a millisecond and carries
up to 100 µs of error at each end. A Chrome trace is the precise
instrument.

The figure covers the sampler's own work — the gauge reads, the aggregation
and the formatting. It does not cover the IPC hop that carries the line:
that is the log bridge's cost, already paid by every other frontend log
line.

#### What the trace says the sampler costs

Measured on the app's own sampler, in the running app, with an empty timer
callback on the same cadence alongside it to establish the trace's floor:

| | Median | Mean |
|---|---|---|
| The empty callback (the trace's floor) | 0.05 ms | 0.06 ms |
| The sampler's tick | 0.41 ms | 0.50 ms |
| **The sampler's work, over the floor** | **0.36 ms** | **0.44 ms** |

Fifteen consecutive windows, one tick each, the window that also takes the
animation census among the most expensive (0.80 ms) and the very first tick —
cold, before the JIT has seen the code at all — the most expensive of all
(1.62 ms). That is inside the 0.5 ms budget the issue sets, and it is the
figure that the census cadence buys: with the animation list read on every
window the same measurement came out at 0.73 ms over the floor.

#### Measuring the cost honestly

Three traps make a self-reported `cost_ms` the wrong instrument on its own,
and all three are worth knowing about before anyone "optimises" this line:

1. **A tight loop measures the wrong thing.** Benchmarking `sample()` 500
   times in a row measures JIT-optimised code. The real sampler ticks once
   every ten seconds, so its code never gets hot. The same source is an order
   of magnitude slower cold.
2. **The trace has a floor.** A `FunctionCall` trace event for a timer
   callback that does *nothing* still reads ~0.05 ms. That is the cost of the
   callback dispatch under tracing, not work the sampler did.
3. **The trace does not inflate the sampler.** Measuring `sample()` with the
   trace running and not running gives the same figure (0.032 ms against
   0.030 ms), so tracing is not what makes the sampled work look expensive.

The measurement that settles it subtracts the floor: the sampler's callback
against an empty callback on the same cadence, under the same trace, in the
same page.

### Verification

`tests/unit/renderer-health.test.ts` drives the sampler with a mocked
`PerformanceObserver` and asserts the whole line, field for field. The
native side is covered by the Rust tests in
`src-tauri/src/diagnostics/renderer.rs` and
`src-tauri/src/commands/frontend_log.rs`.

## Related

- [The Probe panel](probe-ui.md) — the in-app view of the same surfaces.
- [Frontend IPC](frontend-ipc.md) — the event transport that counts the IPC
  events the line reports.
- [Terminals](terminals.md) — the xterm and WebGL lifecycle the terminal
  gauges read.
- [Windows](../development/windows.md) and
  [startup and profiles](../development/startup-and-profiles.md) — the
  frameless window and the per-worktree profile the capture reads its logs
  from.
