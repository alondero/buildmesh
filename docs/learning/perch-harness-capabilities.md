---
name: perch-harness-capabilities
description: Capability contract and subscription usage meter for the Perch CLI harness
metadata:
  type: reference
  harness: perch
  verified_cli_version: 2.4.147
---

# Perch harness and subscription usage

Audience: maintainers changing the Perch adapter or its usage meter.
Status: launch, transcript and prompt-delivery evidence current against perchai-cli 2.4.147 on 2026-12-04, attention evidence on 2026-12-10; hosted allowance evidence is from 2.4.116 on 2026-10-24.

Perch is both an interactive coding CLI and a subscription. Buildmesh launches
the interactive `perch` process, resumes it with the thread id it minted, and
reads that account's hosted allowance in Perch Tokens (PT). Install and sign-in
stay with the Perch CLI. Buildmesh does not call `perch login`, and a failed
token refresh does not delete the saved session.

## Sources

Verified against:

- Installed `perchai-cli` 2.4.147 (`dist/perch.mjs` and a live Windows PTY).
  `perch --version` and `perch --help` are unknown flags; the version is the
  package's `package.json` and appears in the interactive footer. The usage
  meter account-shape evidence below was first verified in 2.4.116.
- Public docs: [Using the CLI](https://www.perchai.app/docs/using-perch/cli),
  [Starter plan](https://www.perchai.app/docs/plans/starter),
  [Pro plan](https://www.perchai.app/docs/plans/pro), and
  [pricing](https://www.perchai.app/pricing).
- Buildmesh adapters: `src-tauri/src/agent/provider/adapters/perch.rs` and
  `src-tauri/src/services/usage/adapters/perch.rs`.

The account response shape comes from that CLI source. A live
`GET /api/perchai/account` with an expired access token returned HTTP 401
`not_authenticated`. A live account read on 2026-10-24 confirmed the payload
shape: `usageMeter` carries the rolling windows' `nextFreedAt` and no monthly
reset, and `billingSubscription` is `null` on a free plan. The meter tests
use synthetic fixtures.

## Launch

`perch` opens a terminal UI and does not take a positional prompt. `perch run`
exits after one request, so it is not the durable node. The interactive parser
rejects `--model` and `--effort`: those flags belong to `perch run`, not to the
interactive session. Prefill therefore stays off in the CLI-argument sense; a
Buildmesh prompt is typed into the live PTY instead.

| Platform | Spawn |
|---|---|
| Windows | `perch` through `cmd.exe`, because the npm install is a `.cmd` shim |
| macOS and Linux | `perch` directly |

The binary is advertised on Windows, macOS, and Linux. Detection looks for
`perch` on `PATH` and a `.perch` config directory. Perch is not excluded from
WSL cross-runtime probing.

A fresh unattended launch is `--permission take_the_wheel --thread <id>`.
Prompt mode is `--thread <id>` with no permission flag, so the CLI keeps the
saved human session. The default in Buildmesh is unattended. Extra CLI
arguments from a saved configuration are forwarded. Empty model values, a
leading `-`, and CR or LF are rejected before launch.

Interactive model and effort are durable settings, not argv. Perch reads
`<settings>/cli-settings.json`, where `<settings>` is
`PERCH_CLI_SETTINGS_DIR` or `~/.perch`. Buildmesh prepares a per-node settings
directory, copies the user's existing `cli-settings.json` when one exists, and
then applies the Launch Configuration:

- roost tier spellings `standard`, `standard 1m`, `pro`, `pro 1m`/`max` map to
  Perch's internal `standard`, `standard_max`, `pro`, and `pro_max` values in
  `roostChoice`; choosing a tier clears `manualModelOptionId`;
- any other non-empty model string is passed through as `manualModelOptionId`;
- effort is written as `effort.level`, preserving `effort.orchestration` and
  unrelated user settings;
- when neither model nor effort is configured, the generated file is removed
  and Perch reads its ordinary user settings.

The closed effort set is `off`, `low`, `medium`, `high`, `xhigh`, `max`, and
`ultra`. The CLI also has `--thinking`. Buildmesh does not pass it.

Buildmesh mints the thread id and passes `--thread` on both a fresh spawn and
a resume. Auto-resume on startup is on. Perch does not print the id for later
capture. Thread files live under `~/.perch/threads/<user-scope>/` (the threads
root is overridable with `PERCH_CLI_STATE_DIR`).

Interactive input evidence from a live Windows PTY on 2.4.147:

- the composer is live once Perch enables bracketed paste with the terminal
  mode `ESC [ ? 2004 h`; the footer then shows the signed-in account and
  version;
- a bracketed paste sent 150 ms after spawn, before that mode appeared, was
  still buffered and rendered in the composer — nevertheless Buildmesh waits
  for the mode so typed delivery is ordered behind the interactive UI rather
  than the splash;
- inside that paste, CR line endings became separate composer lines
  (`early alpha probe` and `early beta probe`). LF is not reliable through
  Windows ConPTY, so Buildmesh converts multiline prompt newlines to CR for
  Perch just as a manual xterm.js paste does;
- large pastes can collapse to a `[Pasted text #N]` chip. The chip is not the
  prompt text, so Perch keeps the generic timing/activity paste gate rather
  than a full-text rendered gate.

## Transcript and Circuit observation

Perch atomically rewrites one whole JSON document per thread at
`~/.perch/threads/<user-scope>/<thread-id>.json`. The useful shapes verified
in real 2.4.147 documents are:

- `recentMessages`: durable user/assistant dialogue entries with `role` and
  `text`;
- `threadSession.threadWireMessages`: OpenAI-style wire messages. User and
  assistant messages carry string `content`; assistant tool use is in
  `tool_calls[].function`, whose `arguments` is itself a JSON-encoded string;
  tool results are separate `role: "tool"` messages;
- `inFlightTurn`: present as an object while a turn is running, and null or
  absent after the completed turn is published;
- `updatedAt`: an RFC 3339 publication time.

Buildmesh's reader prefers the wire messages for Node Glance activity, filters
background/agent notices out of the user prompt, caps tool-call input, and
falls back to `recentMessages` for older or simpler documents. A completed
turn requires an idle document, uses `updatedAt` as its completion time, and
uses the latest assistant text as the native report. Perch exposes no owned
child/background registry and no per-turn token. The reader therefore derives
only a publication-distinct completion revision (`<thread-id>:<updated-ms>`);
Circuits treat turn identity as session-fenced, not authoritative. The native
pull still has the ordinary input, session-incarnation, submit-time and
file-stability fences, so a stale idle document cannot complete a newer prompt.
Ownership remains explicitly uncovered.

Extra CLI arguments from a saved configuration are forwarded. A Perch node
can resume its process, and because it also has a transcript it appears in the
archived-node picker.

## Attention

Perch has no hook file, but it reports its own state to a terminal multiplexer
called herdr, and that report is an ordinary program call. With `HERDR_ENV=1`,
`HERDR_PANE_ID` and `HERDR_BIN_PATH` in its environment, Perch 2.4.147 runs

```text
<HERDR_BIN_PATH> pane report-agent <pane id> --source perch --agent perch
    --state idle|working|blocked --seq <ms> [--message <text>]
    [--agent-session-id <thread> -- perch --thread <thread> --permission <mode>]
```

when its state changes, and `pane release-agent …` on exit. The call has no
shell, no standard streams and a hidden window, is killed after 2 seconds, and
calls are serialised with later states replacing a queued one. The child
inherits Perch's environment, so `BUILDMESH_PORT` and `BUILDMESH_SESSION_ID`
reach it.

Observed live on native Windows, with Buildmesh's own executable as the
reporter and a local listener in place of the app: `idle` at boot before any
prompt, `working` about 0.4 seconds after a prompt was submitted, `idle` when
the turn ended, and `blocked` with `--message "Waiting for your approval"` when
a file write needed approval under `--permission default`. The other two
messages (`Plan waiting for your approval`, `Waiting for your answer`) and the
200-character limit are read from the CLI source. A report cost about 60 to 80
milliseconds once the executable was warm.

Buildmesh sets those three variables when it launches Perch:

- `HERDR_BIN_PATH` is Buildmesh's own executable. Called with `pane` as its
  first argument it never opens the application: for `pane report-agent …` it
  exits after one loopback `POST /api/attention/<node id>`. For a WSL node it
  is a generated shell script, `perch-settings/perch-state-report.sh` under the app-data root, which
  posts through `curl.exe` or `curl`; that script was run inside WSL from the
  Windows drive against a Windows-side listener.
- `BUILDMESH_PERCH_TURN_MARKER` names a per-node file. A `working` or
  `blocked` report creates it, and each launch removes it. An `idle` with no
  marker is the boot report and is posted as `started`, which the route
  ignores; an `idle` with the marker is a finished turn.

| Report | Attention route result |
|---|---|
| `started` | Ignored |
| `working` | Work resumed |
| `idle` after work | Turn completed |
| `blocked`, message containing `answer` | Question requested |
| `blocked`, message containing `approval` | Permission requested |
| `blocked`, any other message | Input required |

Sub-sessions. Perch reads the same two variables (`HERDR_BIN_PATH` and
`HERDR_PANE_ID`) for a second purpose: when the user starts a sub-session it
asks herdr to open a pane for it, instead of starting the detached
`perch run --thread <id> … --session-origin <id>` it uses when no multiplexer
is present. It first runs `<bin> pane --help` and `<bin> pane split --help`,
then `<bin> pane split <pane id> --cwd <dir> --command <shell command>`, and
treats a non-zero exit as a failed launch (source). If nothing answered those
calls Perch would fall back to `tmux split-window`, which fails outside tmux,
so setting the variables alone would stop sub-sessions from starting.
Buildmesh's reporter therefore answers both help calls and, for `pane split`,
starts that detached `perch run` in the given directory, with the same
process flags Node uses for a detached child; any other command is refused
with exit code 1. One difference from Perch's own background launch: the
child's output is discarded, where Perch would append it to
`sessions/<thread>.log`. Both reporters were exercised with a
stand-in command (native Windows executable, and the script under Git Bash and
inside WSL). A real Perch sub-session was not started in this investigation,
and the sub-session feature is gated per account in the CLI. Showing a
sub-session as its own Buildmesh node is not built.

Limits. The wait kind is read from Perch's English status text. A turn that
starts and ends inside the 2-second reporting window of the boot report could
lose its `working` report, and that first turn's `idle` would then be read as
the boot report. Child and background work are not reported. A Circuit does not
use these reports: it keeps the thread-document pull above.

## Verified but not built

`perch run - --json --mode ask [--thread <id>] [--model …] [--effort …]` reads
a prompt from standard input, exits, and prints one JSON document with
`status`, `threadId`, `assistantText` and the event list (live, 2.4.147). That
is enough for a background-inference recipe (node naming, classifiers). It was
not wired because a 4-second turn took about 20 seconds end to end against a
30-second deadline, the result needs a new answer extractor, and the run
writes a thread unless `PERCH_CLI_STATE_DIR` is redirected. `perch acp` (Agent
Client Protocol) also exists and was not explored.

## Published allowances

Public plan docs, checked 2026-10-24. One PT is $0.001 of hosted-model usage.

| Plan | Allowance |
|---|---|
| Starter | 20,000 PT each billing period |
| Pro Roost | No fixed monthly cap. 5,000 PT per rolling 5 hours and 20,000 PT per rolling 7 days |
| Pro manual selection | 15,000 PT per rolling 5 hours, 37,500 PT per rolling 7 days, and 75,000 PT per billing period |

Bring-your-own-key usage is billed by the user's provider and does not consume
the hosted allowance.

## Usage meter

The provider account id is `perch`, the same id as the harness, and the CLI
owns the credential. The meter's link is the Pro plan guide, labelled
**Usage guide**. The Starter guide is the matching page for the free plan.
Neither URL is a settings deep link.

The session file is `~/.perch/cli-auth-session.json`, or
`$PERCH_CLI_AUTH_DIR/cli-auth-session.json`. On macOS the session itself is the
login keychain item `app.perchai.cli-auth` / `default`, unless
`PERCH_CLI_AUTH_DIR` is set. The refresh lock and the invalid-grant marker
always stay in that directory.

A usable session has version 1, a non-empty `appUrl` and `accessToken`, and an
`updatedAt`. `expiresAt` is optional. A token is treated as expired at
`now + 90` seconds, including equality. The CLI's stored `appUrl` is the
origin for later requests. In 2.4.116 the CLI's own default web origin is
`https://chat.perchai.app`.

Buildmesh refreshes when the access token is inside that skew and a refresh
token is present, and once more when the account call returns 401. Refresh
takes the exclusive lock `cli-auth-refresh.lock` (a lock older than 30 seconds
is replaced; otherwise the call waits up to 15 seconds). It reads
`GET {appUrl}/api/perch-terminal/cli-auth/config`, then posts the refresh token
to that config's Supabase token endpoint. The rotated refresh token is written
back. An invalid grant records a one-day hash marker and leaves the session
file in place. A network failure, a bad config, or any other non-grant error
does not write that marker and does not delete the session.

The meter then calls `GET {appUrl}/api/perchai/account`. Row shapes follow the
CLI's own display rules:

- Monthly hosted spend is `ceil(usd / 0.001)` PT. Rolling windows are
  `round(usd * 1000)` PT and are omitted when the cap is not positive.
- A capped row is a percentage window, and only that. It is not also an
  explicit meter: the panel's "Amount used / Limit / Remaining" block would
  repeat the bar it sits under, so Buildmesh does not emit one for Perch.
  An uncapped row has no percentage to draw, so it stays an explicit meter.
- A rolling window's reset time is kept only when `nextFreedAt` parses.
  Buildmesh does not invent one. The monthly allowance follows the
  subscription's billing period, so its reset comes from the account
  payload's `billingSubscription` period end, and only when Perch sends one:
  free plans send `null` there and keep no monthly reset. A subscription
  shape Buildmesh does not recognise yields no reset rather than a wrong one.
- Starter (and a plan labelled Starter) is one Monthly row. The default limit
  is 20,000 PT. A positive `usage.monthly_pt` entitlement replaces it.
- Pro does not show a monthly Roost percentage. The detail notes "Roost fair
  use", then the enabled 5-hour and 7-day Roost windows, then Manual monthly
  (75,000 PT unless `usage.manual_monthly_pt` is a positive entitlement) and
  the enabled manual rolling windows. The Manual row carries the billing
  period's end as its reset.
- Admin, internal membership, or an `internal` plan is one Monthly meter with
  no individual limit, showing the PT already used. It is not a percentage bar.
- `billingLane` exactly `byo` is reported as managed by the user's own API key,
  with no quota rows.
- Top-level daily and weekly PT fields feed the CLI's activity line. They are
  not quota windows.
- Positive `creditBalancePt` is mentioned in the detail. It is not an ISO
  currency balance.

A missing session reports that Perch is not signed in and points at
`perch login`. An expired login that cannot be refreshed reports that the
login expired and points at the same command. Other failures say the account
was unavailable and do not echo the response body.

## Related

- [Harness capabilities matrix](harness-capabilities-matrix.md)
- [Attention system](../development/attention.md)
- [User guide: harnesses](../user-guide.md#harnesses-and-capabilities)
- [Provider usage contract](../development/providers.md)
- [Usage page destinations](../research/provider-usage-pages.md)
