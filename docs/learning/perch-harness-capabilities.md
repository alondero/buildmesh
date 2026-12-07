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
Status: launch, transcript and prompt-delivery evidence current against perchai-cli 2.4.147 on 2026-12-04; hosted allowance evidence is from 2.4.116 on 2026-10-24.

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

There is no attention hook and no passive turn watcher. Extra CLI arguments
from a saved configuration are forwarded. A Perch node can resume its process,
and it does not appear in the archived-node picker.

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
- [User guide: harnesses](../user-guide.md#harnesses-and-capabilities)
- [Provider usage contract](../development/providers.md)
- [Usage page destinations](../research/provider-usage-pages.md)
