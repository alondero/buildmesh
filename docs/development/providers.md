# Model providers, credentials, and spawn recipes

Status: current

## First-class Model Providers and the credential-per-row invariant

A **First-class Model Provider** is one Model Provider Buildmesh ships built-in
knowledge of — brand identity (icon, accent colour), billing model, and a Usage
Meter fetcher. Examples: Anthropic, MiniMax, Kimi (Moonshot). Rendered as one
card on the Providers page; polled by one Usage Meter fetcher. See CONTEXT.md
"First-class Model Provider" for the canonical definition.

**The invariant — one credential/billing identity per row.** Per CONTEXT.md,
"Usage follows the credential, not the pairing" — proxying one credential
through several harnesses is still one Usage Meter (a single Moonshot API key
used via Claude Code and via Codex is one wallet). A provider MAY legitimately
expose multiple Usage Meters (e.g. an Anthropic subscription *and* an API
wallet — different billing relationships, same brand). What is forbidden is
*duplicate rows for the same credential/billing identity* — that produces
two cards on the Providers page, two fetcher paths, and confusing UI.

**Usage Meter contract.** Rust owns the additive wire model in
`services/usage/types.rs`; `cargo test` generates its TypeScript consumers.
`ProviderUsage.windows` and `.balance` remain the compatibility path for
rolling percentage quotas and wallets. New adapters may additionally provide
a verbatim `plan` label and explicit `meters`: `metered` carries a
`UsageAmount` (used, optional limit/remaining, unit, optional percentage and
reset), `no_individual_limit` carries the same amount without inventing a
limit, and `unlimited`, `managed_externally`, and `unavailable` distinguish
valid non-percentage states. The UI renders zero as zero; only an absent legacy
percentage or an explicit unavailable state is labelled "Unavailable". The Codex
adapter maps ChatGPT `plan_type`, rolling windows, top-level extra rate limits,
credit balance, and `spend_control.individual_limit` into that contract; a null
`rate_limit` is a valid Business/Enterprise snapshot rather than a parse error.
Muse Code (`muse-code`) reads the harness OAuth credential and calls Meta's
`POST /muse-code/key` reconciliation endpoint. Its `subs_usage.window` and
`subs_usage.weekly` supply percentages and Unix-second reset times; the plan
label comes from `subs_tier_name`. Windows tries the native login first —
one resolution in launcher precedence (`MUSE_AUTH_PATH`, then absolute
`XDG_CONFIG_HOME`, then `%USERPROFILE%` with `HOME` as a last resort) —
then the WSL guest credential path, using the first file that holds an
OAuth login.
Never derive remaining allowance from local requests or MSP token/context
events, and never fold it into a Meta Model API pay-as-you-go wallet.

**Peak hours.** A provider that publishes a higher rate at some times of day
returns its schedules from `UsageAdapter::peak_hours`; the constants
are in `services/usage/peak_hours.rs`. Each `PeakSchedule` names a group
of models and lists its peak spans as minutes of the UTC week, so clients read
the state from their own clock (`src/lib/peakHours.ts`, mirrored by
`getUsagePeakState` in `UsageFormat.kt`) and it changes without a refetch.
Fixed UTC minutes hold all year because the providers publish these hours in
UTC or China Standard Time, which has no daylight saving. Off-peak is
15:00-01:00 UTC daily for MiniMax's models
([offer](https://platform.minimax.io/docs/m-plan/off-peak-offer)); peak is
01:00-04:00 and 06:00-10:00 UTC, Monday to Friday, for DeepSeek
([pricing](https://api-docs.deepseek.com/quick_start/pricing)).
MiniMax has two groups, its own models in MiniMax Code and DeepSeek Flash; DeepSeek has one.
MiniMax's off-peak offer covers MiniMax Code only and has no announced end date.
DeepSeek also treats Chinese public holidays as off-peak; that calendar is not
modelled, so those days can show as peak, and the row's tooltip on the desktop
says so. When a provider changes its hours, update the constants and their test.

**OpenCode Go usage.** The native adapter reads
`GET https://opencode.ai/inference/go/v1/usage`. `usage.rolling`, `.weekly`, and
`.monthly` supply the 5-hour, Weekly, and Monthly percentages and reset
datetimes. Preserve those server values; weekly resets are Monday UTC and
monthly resets follow the subscription anniversary, including its time of day.
The API may floor percentages where the Console rounds them. See the
[investigation and authenticated comparison](../research/opencode-go-usage.md).

OpenCode 2's selected `opencode` credential in `opencode.db` supplies the OAuth
access token or API key plus `metadata.orgID` as `x-opencode-org-id`. Selection
matches the CLI: active first, then newest creation time and ID. Legacy key
`configuration` overrides matching metadata. The adapter opens SQLite read-only
and follows `XDG_DATA_HOME` (default `~/.local/share`) and `OPENCODE_DB` (absolute
or relative to the `opencode` data directory). Custom channel databases need an
explicit `OPENCODE_DB`; custom Console hosts are not supported. If there is no
native Console credential, the legacy `auth.json` `opencode-go.key` supplies the bearer.
A malformed or rejected selected credential does not fall back to another key.
The salted cache identity includes the token and workspace.

Quota reads do not use Buildmesh's legacy `opencode:console` credential or local
session costs. Native OAuth renewal stays with OpenCode, which coordinates
rotating refresh tokens across processes. Expired native sessions return a
rejected outcome with guidance to open OpenCode and refresh usage. The shared
meter gate may hide rejected native readings or show a last-known reading.
Missing auth, rejected access, rate limits,
transport errors, and malformed quota data use the shared outcome and last-known
reading paths; a failed read does not manufacture zero usage or reset dates.

**Where a new provider's usage endpoint goes.** The seam is
`UsageAdapter` (`services/usage/adapter.rs`), and a new provider's file under
`services/usage/adapters/` owns that provider's whole fetch: the credential
read, the HTTP request, the response parse, and the wording that provider
uses for a failure. The shared `fetch_usage` driver
in the same module owns the request → status → parse flow for the adapters
that use it — the list is in `adapters/mod.rs`; the adapter supplies the
request builder, the parse step and a `ResponsePolicy` (in
`services/usage/outcome.rs`) for the wording. `agy` uses the driver for its
model-API fallback only; its quota-summary read carries its own status
handling, as do the adapters outside that list. A provider that needs a
second, best-effort read — Command Code's subscription lookup supplies the
monthly meter the credits endpoint does not carry — uses the driver's
enrichment (`services/usage/adapter.rs`), so a failed second read leaves the
first read's reading standing. A new provider therefore gets a new file
under `services/usage/adapters/`, registered in `adapters/mod.rs` and
dispatched from `catalog.rs`. `services/usage.rs` is orchestration only: it
holds no provider HTTP code, token read, or response parse (issue #2528).

**Freebuff runs only as its own official client.** Freebuff's terms allow its
free tier only through its official clients and require a person to submit
each request, so Buildmesh makes no request to Freebuff's servers: Freebuff has
no usage meter and no model catalog fetcher, and the Providers page shows its
usage as not tracked. The adapter never sets `FREEBUFF_CONFIG_DIR`, copies the
CLI's `credentials.json` or `device-key.json`, or writes `settings.json`, so
Freebuff offers no model or effort override; the person picks a model with
`/model`. The descriptor declares `person_submits_prompts`: Freebuff accepts no
initial prompt, has no Circuit result-file handoff or turn signal (the Circuit
and reviewer gates refuse it), and every automated input path refuses it with a
message to type the prompt (`prompt_delivery::deliver`,
`PreparedPrompt::prepare`, and the Coordinator's `PtyDriver::send_prompt`, which
answers HTTP 409 `person_submits_prompts`). Agents cannot start a Freebuff
session either: the Coordinator's `/nodes/create` route and the MCP
`spawn_node` tool answer HTTP 403 `person_starts_session`,
`auto_resume_on_startup` is false, and a clean exit or a `kill_agent` marks the
node `Suspended` rather than `Idle` so the terminal's idle auto-spawn does not
relaunch it. A fresh launch passes no chat id; the
adapter records, read-only, the only chat folder Freebuff started for the
project within thirty seconds of the launch, once it holds saved state (two
such folders record nothing), and resumes it with `--continue <id>`. Startup
identity recovery runs for Freebuff even though it is not auto-resumed
(`session_recovery::recovers_identity_at_startup`). The decision and its history are in
[ADR 0074](../adr/0074-freebuff-runs-only-as-its-own-official-client.md); the
chat store layout is in the
[Freebuff notes](../learning/freebuff-harness-capabilities.md).

**Perch subscription usage.** Perch owns its sign-in. The session file is
`~/.perch/cli-auth-session.json`, or `$PERCH_CLI_AUTH_DIR/cli-auth-session.json`.
On macOS the session lives in the login keychain (service `app.perchai.cli-auth`,
account `default`) unless `PERCH_CLI_AUTH_DIR` is set. The refresh lock and the
invalid-grant marker stay in that directory either way. Buildmesh refreshes an
expired access token and writes the rotated refresh token back. A failed refresh
does not delete the session. Sign in with `perch login`. The meter reads
`GET {appUrl}/api/perchai/account`. One PT is $0.001. Starter is one Monthly row
(20,000 PT unless an entitlement says otherwise). Pro does not invent a monthly
Roost percentage: the detail says "Roost fair use", then rolling 5-hour and 7-day
windows when the payload enables them and the cap is positive, then Manual monthly
(75,000 PT unless an entitlement overrides it) and the manual rolling windows. A
capped row is a percentage window and only that — Perch emits no explicit
"Amount used / Limit / Remaining" meter, because that block would repeat the bar
it sits under. An uncapped row keeps its meter. A rolling window's reset time is
copied from `nextFreedAt` only when that string parses. The monthly allowance
follows the subscription's billing period, so its reset comes from the payload's
`billingSubscription` period end when Perch sends one; free plans send `null`
there and keep no monthly reset, and an unrecognised subscription shape yields no
reset rather than a wrong one. Buildmesh does not invent one. An admin,
internal, or internal-plan account is one Monthly meter with no individual limit
and the PT already used. Bring-your-own-key (`billingLane` exactly `byo`) is
managed externally. Confirmed against perchai-cli 2.4.116 source and a live
account read on 2026-10-24, whose payload carries the rolling windows'
`nextFreedAt`, no monthly reset, and a null `billingSubscription` on a free
plan. The usage link is the
[Pro plan guide](https://www.perchai.app/docs/plans/pro) (Starter is
[documented separately](https://www.perchai.app/docs/plans/starter)), labelled
**Usage guide**, not a settings deep link.

**Devin usage.** Devin CLI owns its sign-in (`devin auth login`). Credentials
live in `%APPDATA%\devin\credentials.toml` on Windows or
`$XDG_DATA_HOME/devin/credentials.toml` (falling back to
`~/.local/share/devin/credentials.toml`) on Unix, with `WINDSURF_API_KEY` and
`WINDSURF_API_SERVER_URL` environment fallbacks. Buildmesh posts ConnectRPC JSON
to `POST {api_server_url}/exa.seat_management_pb.SeatManagementService/GetUserStatus`
(defaulting `api_server_url` to `https://server.codeium.com`), renders Daily and
Weekly quota windows (`100 - remainingPercent`), surfaces positive
`overageBalanceMicros` as a `USD` balance, and falls back to ACU/dollar
billing-cycle meters or legacy prompt credits when quota windows are absent.
ConnectRPC JSON omits zero-valued scalar fields, so a fully consumed quota has
no `*QuotaRemainingPercent` member; when that window's reset timestamp is still
present, the absent remainder means zero remaining (a full 100% bar), not an
absent window. The usage link is
`https://app.devin.ai/settings/usage` (**View usage**).

**Observed Session Telemetry is not a Usage Meter.** Muse MSP
`session/tokenUsage` and `session/contextUsage` notifications are ingested by
`agent/provider/muse/telemetry.rs`, stored per Agent Node, and surfaced on
Node Detail plus the Node Digest `observed_session_telemetry` field. The
payload is labelled `kind: observed_session_telemetry`. Do not route it
through `UsageAdapter`, `get_provider_meters`, or the Usage probe tab, and
do not derive remaining quota, reset time, or dollar spend from it. Cache
read/write counters stay separate from counted-once `prompt_tokens`. The
Muse lifecycle task should call `telemetry::ingest_line` for every
`MspTransport::events()` notification once that transport exists.

**Observed Token Use is not a Usage Meter either (#3084).** Node- and
Mesh-level token counts are read from harness transcripts by
`services/node_usage/` and stored in `db/node_usage.rs`; the payloads carry
`kind: observed_token_use`. Only harnesses whose transcripts carry counters are
read (`counter_format_for`): Claude Code (`message.usage` per assistant record,
merged by `message.id`; sidechain records and `<session>/subagents/*.jsonl`
count as subagent use) and Codex (`event_msg` `token_count`
`info.total_token_usage`, stored as deltas between cumulative readings, keyed
by the reading so a replayed history is counted once). Every other harness
reports `unsupported`, never zero. Triggers on `agent_nodes` record each
`cli_session_id` a node holds in `agent_node_sessions`, so usage survives
resume, continuation and `/clear` without each writer knowing about it. The
session row keeps the harness the node was launched with
(`spawn_configuration` `resolved.harness.harness`, else `provider`), and a read
also tries the node's current harness format. A Circuit Run's figure is the
requests of its steps' Agent Nodes between the run's `created_at` and, once
completed, failed or cancelled, its `updated_at`, within the period; only
runs with counted requests are listed, newest 20 first. The window is the
run's, not each step's, so it is approximate: runs that share an Agent Node
each count the same requests, and a paused or pending run keeps counting its
nodes' later requests until it ends. A read
starts at the stored offset of the last complete line
(`agent_node_usage_sources`), or from the start when the file shrank or kept
its length with a new modification time, and each request is one
`agent_node_usage_records` row whose counters take the larger value on
conflict, so a request read mid-stream is completed later and a repeated one is
counted once. Rows older than 30 days are not written, and at most once an
hour a read prunes them everywhere (`prune_now`). The same pass drops a session
row only when nothing in the period can still be read from it: a removed node's
session once the node was removed before the period, or an old session the node
no longer holds whose harness has no counters, or whose transcript files are
all last modified before the period or gone from a folder that can still be
reached (checked on disk, not from the stored scan). A session never read keeps its row while the node lives. A
`BEFORE DELETE` trigger copies the path columns of a node that held a session
into `agent_node_usage_removed_nodes`, so a deleted node's transcripts can
still be found and it stays in its Mesh's rollup, flagged `removed`. A Mesh
rollup lists the mesh's non-archived nodes (`list_active_agent_nodes_by_mesh`)
and reads the listed nodes' source states in one statement
(`source_states_for_nodes`), so an archived node's transcript is not scanned and
the pass costs one query per mesh rather than one per node; the
`services::node_usage::tests::a_mesh_rollup_reads_every_source_state_in_one_query_and_skips_archived_nodes`
trace counts that read once for a three-node mesh. SQLite
refuses `ALTER TABLE agent_nodes DROP COLUMN` on a column that trigger names,
so a migration or test that drops one drops the trigger first. A transcript that is
found but cannot be read reports `transcript_unreadable`, never observed zero.
The read happens on demand from `get_node_token_use` / `get_mesh_token_use` on
the blocking pool; the backend has no poller, and only an open Token Use tab
re-reads every 30 seconds. Node figures appear in the
sidebar Node Glance card and the grid node menu; Mesh figures in the Token Use
Probe destination. Known limits: a Codex rollout that resumes with running
totals but without replaying the earlier events counts those totals again, and
Codex subagent use is not told apart from the parent's, and a node with one
readable and one unreadable session reports the readable part as observed.

**Usage Meter misses coalesce per credential identity (#2021).** The 5-minute TTL cache in `services/usage/cache.rs` collapses *sequential* reads; it cannot collapse a burst of *concurrent* cold reads. `cached_outcome_and_usage` therefore joins a per-`(provider, identity)` single-flight (`join_flight`) on a miss: the first caller becomes the Leader and performs the vendor fetch, concurrent callers for the same identity become Followers and wait on a `Condvar` for the leader's `(UsageOutcome, ProviderUsage)` pair. The adapter seam is synchronous, so the followers are the `spawn_blocking` threads the command already uses. No lock is held across the vendor round-trip, and a different provider *or a different credential for the same provider* gets its own slot, so unrelated providers are never serialized behind the slowest one. `force_refresh` skips the TTL read but still joins the flight: the leader is making a live request, so its result is fresh by construction (two simultaneous Refresh presses collapse to one vendor call). Followers receive the leader's **outcome**, not a value re-derived from the cached wire triple, so the `NoCredential`/`Rejected` distinction the gate depends on survives coalescing. `LeaderGuard`'s `Drop` releases the slot and publishes an `Unavailable` fallback on every exit path, including a panic, so a failed fetch stays visible and no caller can block forever. The pattern mirrors `services::gh_auth_cache.rs` (`misses: AtomicU64`).

**Usage page links.** Each `UsageAdapter` owns an optional `usage_page` for
its billing identity: a `UsagePage` URL and label that distinguish dashboards
from console, guide, or subscription fallbacks. `assemble_meters` attaches it as
additive `ProviderMeters.usagePage`, including disabled, failed, and remembered readings;
URLs are metadata, not stored in the reading caches. The catalog omits the link
when a reading reports `managed_externally`, and unknown providers have none.
The Usage panel renders it through `SafeLink` to open the system browser, as
an icon-only external-link button in the row's header beside the provider name
rather than a labelled link of its own, so a meter's height does not grow with
the destination. The control is a 24px hit target. The label travels in the
`ariaLabel` and hover `title` instead of visible text.

The icon-only form suits a row that already shows the provider name. Labelled
open actions (the pull-request pill, the Git Issues and pull-request headers,
and the mobile View action) keep their words and append the same icon. Prefer
a labelled link where the surrounding row does not already name the destination.
Provider destinations and first-party evidence are recorded in
[the usage-page research](../research/provider-usage-pages.md).

**Usage cache identity.** The five-minute cache is keyed by provider plus an
opaque account/authentication-source fingerprint selected through the
`UsageAdapter` seam. Keyed adapters receive a process-salted SHA-256
credential fingerprint automatically; native adapters override the identity
when their provider can select OAuth, cloud, workspace, or other credential
sources. Fingerprints keep tokens, keys, account identifiers, and credential
paths out of cache keys and logs. A repeated identity keeps the existing TTL
hit; changing account or auth source starts a distinct entry.

**Usage Meter last-known fallback.** A second, *durable* tier
(`services/usage/last_known.rs`) keeps the last reading each provider actually
reported in `<app_data_dir>/usage_last_known.json`, for seven days from the last
successful fetch — it survives restarts, unlike the five-minute in-process cache.
When a fetch cannot produce a reading because no usable credential is available
(a harness not signed into yet today, an expired native token),
`assemble_meters` serves that remembered reading instead of hiding the row and
stamps `ProviderMeters.cachedAt` (epoch seconds, `null` for a live fetch) so the
Usage tab can render "Last known value · …" plus a `Cached` header badge with
the fetch instant on hover. A transient failure (rate limit, transport error, or
a provider answering without usable quota) falls back the same way while a
reading is remembered. It is keyed by **provider id**, not
the identity fingerprint (which is process-salted, and for Muse *is* the rotating
access token). It never replaces a live reading or a
rejected-key prompt; with nothing remembered the row is hidden (or errors) as before. See
[ADR-0037](../adr/0037-usage-last-known-fallback.md).

**Usage burn rate.** The same durable store keeps 48 hours of samples per
percentage meter, sent to the UI as `ProviderMeters.history`. Each is stamped with
the time the provider answered (`CachedReading.read_at`), which a five-minute
cache hit keeps, so a repeat adds no sample. `src/lib/usageBurn.ts` turns the samples into a recent rate
and a run-out forecast, shown by `UsageBurnCard` on hover or focus. No timer
reads usage to feed it: provider usage endpoints can rate-limit polling. See
[ADR-0080](../adr/0080-usage-burn-rate-from-readings-already-taken.md).

**Antigravity (`agy`) quota request version gate.** The `agy` meter calls
`POST daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`
with the Antigravity CLI User-Agent, and the API gates the response on the CLI
version that User-Agent advertises. Below cli `1.2.0` it still answers
`HTTP 200` but strips the "Gemini Models" (weekly + 5-hour) group, so both
Gemini meters silently disappear — an old pin is a blank meter, not an error.
`AGY_USER_AGENT` (`services/usage/adapters/agy.rs`) pins the current published CLI version
(`agy --version`), verified live 2026-10-16 at `1.4.0`: `1.1.5` returned only
"Claude and GPT models", `1.2.0` added "Gemini Models", and `1.4.0` also returned
the "Gemini 4 Argon" group.
`agy_user_agent_meets_gemini_quota_version_gate` fails if the pin drifts back
below `1.2.0`, and when a response carries no Gemini group at all
`parse_agy_quota_summary` attaches a `detail` so a re-gate surfaces instead of
blanking.

**Claude Code authentication source.** The Anthropic meter follows Claude's
documented credential precedence rather than always reading
`~/.claude/.credentials.json`. Cloud flags (`CLAUDE_CODE_USE_BEDROCK`,
`CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`) from the process
environment or the user `settings.json` `env` block report
`managed_externally` for AWS Bedrock, Google Vertex AI, or Microsoft Foundry
and must not present a dormant OAuth login as active. Environment API keys,
bearer tokens, and `apiKeyHelper` outrank stored OAuth. `CLAUDE_CODE_OAUTH_TOKEN`
uses that token for the request and derives plan from usage-body plan fields or
the token's own `/api/oauth/profile`, never from a dormant local login.
**Exception — `claude setup-token`:** those tokens are model-request-only
(`user:inference`) and commonly lack `user:profile`. Anthropic's `/usage` and
`/profile` endpoints then return a scope/`permission_error` rather than a
usable plan. Buildmesh keeps the account logged in, surfaces an explicit
scope limitation (not "login expired"), and does not invent a plan name.
Full `/login` OAuth (or a token that includes `user:profile`) is required for
Enterprise plan + spend together. This is an intentional exception to the
"Enterprise OAuth accounts show plan and spend" acceptance criterion for
inference-only env tokens. Named Anthropic profiles
are mode-aware: `user_oauth` uses the profile credential for usage, while
`oidc_federation` (named, active, or env-configured) reports
`managed_externally`. Env federation requires the full WIF set (rule, org,
service account, and identity token/`_FILE`); a partial pair does not suppress
stored OAuth. A set-but-empty `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`
still occupies that credential slot. An active `user_oauth` profile ranks
below a *working* `/login` credential (expired tokens and fetch 401/403 fall
through / retry) and above a missing login. `user:profile` scope failures are HTTP 403 with the explicit scope message:
env tokens mention `setup-token`, Claude Code `/login` credentials guide
`/login`, and named `ANTHROPIC_PROFILE` credentials guide
`ant auth login --profile <actual-name>` (because `/login` cannot repair that
higher-priority profile). Non-scope 401/403 auth failures are likewise
origin-aware: env tokens guide refreshing or unsetting
`CLAUDE_CODE_OAUTH_TOKEN`, profiles guide `ant auth login --profile
<actual-name>`, and `/login` store credentials guide `/login`. HTTP 401
remains an expired/revoked credential even if the body mentions scopes. Native OAuth reads the platform store (macOS
Keychain service `Claude Code-credentials`, suffixed from `CLAUDE_CONFIG_DIR`,
with `.credentials.json` as fallback when Keychain is missing or unusable) and
queries `GET /api/oauth/usage` directly — never by spawning the Claude CLI.
Consumer plans keep five-hour and seven-day windows; Enterprise prefers the
`spend` object and falls back to `extra_usage`. A successful `/usage` answer
still evaluates the `/profile` scope signal, but a conclusive profile response
(2xx or the explicit scope 403) is memoized for the process lifetime against a
digest of endpoint plus token. Rotated tokens probe again; transient errors and
non-scope auth failures are not memoized.

**The Spawn Menu is where harness↔provider pairings live.** Its backend list
contains one Spawn Option per **stored** `(harness, provider)` pairing as the
composite id `<harness>:<provider>` (e.g. `claude:kimi`). Pairings are *not*
rows in `BUILTIN_PROVIDER_ACCOUNTS` — they live in
`AppPreferences::provider_pairings` and `effective_pairings` returns stored
rows only (ADR-0025: no auto-derived Claude pairing on key alone). Endpoint
URL + model tiers live on the pairing (Harnesses page), not the account.
Custom API setup on **Providers → Add provider → Other / custom** explicitly
creates an account, a pairing and a user-owned Launch Configuration in one
`PreferencesStore::try_update` transaction (`preferences::custom_providers`).
The `create_custom_provider` command runs that blocking work off the async
worker, emits `provider-list-changed`, and schedules the usual advisory
Responses verification. It never treats a route's existence as verification.
OpenAI means Responses for Codex; Anthropic means Messages for Claude Code.
Provider identity, including Kimi, does not select a different OpenAI wire.
The existing credentials-only option still stores no explicit pairing or
launch configuration for custom accounts. Keys use the existing credential
storage path; endpoints and models remain on the pairing, not the account.

The desktop spawn picker renders harness parents and puts their saved Launch
Configurations in each harness submenu — only user-saved recipes appear, so a
fresh install shows none. The backend also retains
the pairing rows for selectors that still choose a provider route directly.

### The pairing verification warns; it does not gate

A Codex proxy route can
carry a *pairing verification* — a proof, for one exact
`(harness, provider, endpoint, model, credential, runtime, Codex build)`, that
the Responses agent loop answered. That proof goes stale on its own: a routine
`codex-cli` npm update changes the installed version, so the signature no
longer matches and the record turns `Stale` (`stale_after_cli_update_reports_the_cli_change_not_routing`
in `services::provider_verification_tests` pins that transition). **A stale,
missing or failed verification is therefore a warning, not a launch gate** — the
route still appears in the Spawn Menu, still launches, and the session runs. The
user is the one who can say whether a provider/harness combination works, and
refusing to start on an unproven route stops them from trying it at all (the
failure recorded for session 6343: `pairing 'MiniMax' is not launchable: the
Codex CLI changed`). What the state buys is a caveat the user can act on:

- The Spawn Menu row carries `verification_warning` (`ProviderInfo`), which
  names the reason next to the route.
- A launch on such a route emits the `provider-warning` event
  (`ProviderWarningPayload`), which the desktop surfaces as a warning toast.
- An unchecked or stale route schedules a background pairing verification
  while the session runs, so the next launch finds a current record instead of
  asking the user to re-verify by hand. A *failed* check is not re-probed on
  each launch — it needs a credential or endpoint fix first.

The owner is `services::provider_verification`: `codex_proxy_route` returns the
route plus a `VerificationAdvisory` (`Missing` / `Stale` / `Failed`), and
`launchable_on_runtime_with` decides launchability from the route's
*completeness* — account enabled, credential present, endpoint resolvable,
capability contract compatible, a Codex install present — and not from the
verification state: the records drive `route_advisory_with` instead. Those
completeness failures still fail closed with their own reason; they are the
ones trying again cannot fix.

**The registries are independent.** The brand string may coincide across
namespaces, but each registry is the single source of its own kind:

`BuiltInProviderAccount::self_auth` describes the account's credential
ownership: `true` means its CLI manages authentication; `false` means a keyed
account, including Usage Meter-only providers such as OpenAI that have no
first-class inference surface. The keyed Moonshot / Kimi account therefore
has `self_auth: false`, while the Kimi Code CLI Agent Harness manages its own
authentication in the separate harness namespace.

| Registry | What it carries | Example for Kimi |
|---|---|---|
| `BUILTIN_PROVIDER_ACCOUNTS` (`src-tauri/src/preferences/resolver/catalog.rs`) | One row per credential/billing identity. Self-auth rows always appear via `default_provider_accounts`; keyed first-class (`self_auth: false`) are catalog-only until added (`keyed_first_class_catalog`) — credentials + Usage Meter only. | `id: "kimi", self_auth: false` (endpoint on pairing / `first_class_surfaces`) |
| `HarnessProfile` + `Provider::Kimi` enum variant + `KIMI` adapter | The Kimi Code CLI Agent Harness — uses `~/.kimi-code/config.toml` by default for its own auth; Buildmesh doesn't manage the credential. | `HarnessProfile { id: "kimi", harness: "kimi", binaries: &["kimi"] }` + `KimiAdapter` |
| `src-tauri/src/services/usage/catalog.rs` | One row per fetchable Usage Meter: provider id, native-harness visibility gate or account-key lookup, and fetch adapter. Add a meter here instead of creating parallel lists or dispatch matches in `commands/usage.rs`. | `UsageMeterDefinition::keyed("kimi", usage::kimi_usage)` |

The string `"kimi"` appearing in both is fine because the namespaces are
different (`ProviderAccount.id` vs `HarnessProfile.id` / `Provider` enum).
What is **never** fine is two rows in `BUILTIN_PROVIDER_ACCOUNTS` for the same
credential — that produces two cards, two fetcher paths, and confusing UI.

**Pinned by tests** (regression net):
- `builtin_provider_accounts_have_no_via_substring_in_id` (`src-tauri/src/preferences/resolver/catalog_tests.rs`) — any id with `"via"` is a pairing shorthand and must be expressed as a composite Spawn Option (`claude:kimi`), not as a separate row. A mechanical guard against the specific class of bug PR #1044 introduced.
- `kimi_via_claude_id_does_not_exist_in_default_provider_accounts` — the literal dual-id bug.
- `kimi_is_first_class_claude_compatible_with_moonshot_endpoint` — catalog + `first_class_surfaces` shape (not in defaults).
- `provider_accounts_migrates_stored_kimi_via_claude_into_first_class_kimi` — one-time migration for users who picked up PR #1044.
- `loading_preferences_never_persists_builtin_defaults_as_stored_accounts` / `loading_a_legacy_kimi_companion_file_leaves_it_byte_identical` (`src-tauri/src/preferences/resolver/accounts_tests.rs`) — a load must not turn code-defined defaults into stored accounts (issue #2411).
- `default_provider_accounts_are_self_auth_only` / `effective_pairings_stored_only_no_auto_derive` / `migrate_legacy_account_endpoint_into_claude_pairing` — ADR-0025.

**Don't.** Do not add a `kimi-via-claude`-style companion row when restoring
or re-introducing a First-class Model Provider. Keep it in the keyed catalog
(`self_auth: false`) and let the Harnesses page attach pairings explicitly.
If a credential migration is needed (e.g. a user already stored a key against
the companion id), carry it over in a one-time read migration that persists
back to `preferences.json` — don't leave stale data.

**One-shot migration flag.** A read-migration that *auto-derives* state
(ADR-0025: pairing rows for legacy keyed accounts with no Claude attach) must
be gated on a persisted boolean so it runs exactly once per install. Pattern
in `preferences.rs`: `ad0025_account_pairings_migrated: bool` on
`AppPreferences` (`#[serde(default)]` so older installs load as `false`),
set inside `migrate_prefs_json`, then a re-deserialise gate (`serde_json::from_value`
returning `Err` ⇒ keep the on-disk file intact rather than `unwrap_or_default()`,
which previously overwrote a partially-unknown prefs file with defaults — a
silent data-loss path).

**A read is not a licence to persist defaults.** `provider_accounts()` resolves
the effective list as `default_provider_accounts()` merged with the *stored*
`provider_accounts`, and the two lists must not be confused. Anything that
migrates the stored list (`migrate_kimi_companion` in
`src-tauri/src/preferences/resolver/accounts.rs`) therefore runs **before** the
merge and persists only the migrated stored list: a read that wrote the merged
list back stored every built-in default as an account the user never chose
(issue #2411). A legacy file on disk takes a different path — `migrate_prefs_json`
already folds the `kimi-via-claude` companion during classification, before
deserialization, so that migration needs no write-back of its own. (A load can
still rewrite the file for an unrelated reason: the #830 plaintext-key scrub.)

**A read failure is not a licence to write defaults.** `preferences.json` holds
credentials, so an unreadable file must never be replaced by
`AppPreferences::default()`. `preferences::storage` owns that rule: it classifies
the file into `LoadState::{Missing, Healthy, Corrupt}` on every read, publishes
only `Missing` and `Healthy` to the writable cache, and re-checks the file on
every write rather than latching a flag that can disagree with the disk. A
corrupt read still *serves* defaults so read-only callers (spawn routing, the
circuit classifier, the usage panel) keep working; the defaults simply never
reach the disk. `preferences::recovery` owns the bytes: `classify` is pure and
returns a content-free `CorruptionInfo` (a corrupt file may still hold API
keys, so no diagnostic may echo a value), every successful write refreshes an
owner-only `preferences.json.bak`, and `restore_backup` / `reset_to_defaults`
archive the current bytes before replacing them. The replacement itself is a
temp-file-then-`MoveFileExW(MOVEFILE_REPLACE_EXISTING)` write, and Windows
refuses it while the destination is held by a handle that does not share
delete access — an antivirus scanner walking the profile directory is one
such holder, and a reader that still has the file open is another.
`persist_bytes` therefore retries that refusal
(`ERROR_ACCESS_DENIED`, `ERROR_SHARING_VIOLATION`, `ERROR_LOCK_VIOLATION`)
within a bounded budget: each attempt writes a fresh temporary file and
moves it over the target in one step, so a transient holder delays a
settings write rather than losing it. Surface the state as a
*successful* `get_preferences_health` call — never as an `Err` string the UI
has to pattern-match, and never as a `failed` resource status, because the
read itself did succeed.
**The Settings Harnesses pane does not depend on the Spawn Menu — and neither
does its retry.** The attach picker ("Add proxied provider") resolves its whole
`harness_id → compatible accounts` map in one backend call,
`preferences::compatible_providers_by_harness` — keyed by the union of the
effective harness profiles, the harness ids named by stored pairings, and the
harness half of every saved Launch Configuration's spawn option, so it covers
every row the pane can render. `loadPairings` therefore takes no providers list,
and the modal's mount fan-out loads pairings alongside every other resource
(issue #1935). Before that, pairings took its harness ids from `list_providers`
and issued one `compatible_providers_for_harness` per harness, which both cost N
round trips and made the pane open in `providers + pairings` — the Codex install
probe behind `list_providers` could take seconds. Don't reintroduce the
dependency.

`retryResource` in `useSettingsResources` takes no cross-resource preconditions:
every loader reads what it needs, so a retry is just the loader again. The
`retryResource('pairings')` boundary check from #1534 round 4 ("Awaiting providers
list — retry providers first") is **gone** and must not come back. It required a
providers list that no call site ever passed, so Retry on a failed pairings load
re-read nothing and replaced the real error with an unrecoverable message — and
since providers had usually succeeded, the user had no providers banner to be
pointed at and could only recover by reopening the modal. Its original
justification was the provider-menu dependency, so removing that dependency
removed it. When providers genuinely fails, the Harnesses pane renders the
providers banner ahead of the pairings one; that ordering is the affordance the
check was standing in for.

### The Accounts list order is a stored preference, and the Usage Probe reads it

The provider cards in Settings → Providers are orderable: the drag handle on
each card moves a provider, and the chosen order is stored as
`AppPreferences.provider_account_order` — a list of account ids. The resolver
applies it in `preferences::resolver::accounts`, so `provider_accounts()`
already returns the effective list ranked. The Settings account cards, the Usage
meters and the attach picker take their order from that list; the Spawn Menu's
rows are ranked by the harness and proxied-provider orders instead, so the
account order does not move them.

`get_provider_meters` assembles its rows from that list —
`commands::usage::assemble_meters` iterates the accounts in order — so the
Probe Panel's **Usage** tab lists its meters in the order the user chose. The
Spawn Menu is deliberately unaffected: its proxied rows are ranked by
`proxied_provider_order`, not by the account list. The attach picker does
follow the account order, because it offers the same accounts.

The write path is the `set_provider_account_order` command, which stores the
order and emits `provider-list-changed` so the Usage tab re-reads. The stored
list is merged rather than overwritten: an account missing from the list the UI
sent — one the user deleted before the reorder landed — keeps its slot and
returns to the same place when it is added back. That is the same promise
`harness_order` makes for an uninstalled harness.

The provider cards are the drag list: the Accounts pane renders one card
per account and those same cards carry the drag handles, so there is no
second list of the same rows to keep in sync. The Spawn Menu Order pane is a
separate component with its own rows.

Two rules in `AccountOrderList` look arbitrary without their reasoning, so
they are recorded here (ADR 0061 keeps source comments out of the component):

- The handle is rendered on a card only while `accounts.length >= 2` (the
  `sortable` flag in `AccountOrderList.tsx`). Below that threshold the list
  holds one account, and a drag handle there would offer an action the list
  does not support.
- The card wrapper calls `useSortable` and the list component calls
  `useSensors`/`useSensor`, on each render — both calls sit outside any
  conditional. The Rules of Hooks apply per component instance, so a hook
  added only once the row count crossed a threshold would be added on a later
  render and fail with "Rendered more hooks than during the previous render"
  (issue #1542 — the regression class the ESLint `rules-of-hooks` gate
  catches). The handle element is what is conditional; the hook calls are
  not.

## Credentials (Windows Credential Manager)

The Buildmesh-managed OAuth secrets live in Windows Credential Manager under `CRED_TYPE_GENERIC` (the catch-all "store arbitrary bytes" type — domain credentials are a separate `CRED_TYPE_DOMAIN_*` family and we never use them). FFI is hand-rolled over `advapi32!CredReadW` / `CredWriteW` / `CredDeleteW` rather than `windows-sys`, matching the project's "minimal-FFI for the two-or-three functions we actually call" convention (also used by `sandbox::restricted_token`).

- **Surface** (`src-tauri/src/services/windows_cred.rs`):
  - `read(target: &str) -> Result<Vec<u8>, UsageError>` — missing credential collapses to `NoCredential(target)`; empty blob bytes round-trip as `Vec::new()` so a higher-level parser can decide what "empty" means.
  - `write(target: &str, blob: &[u8]) -> Result<(), UsageError>` — upsert via `CredWriteW` with `CRED_PERSIST_LOCAL_MACHINE` (persists across reboots, local-user-scoped; never `CRED_PERSIST_SESSION` — OAuth tokens need to survive logoff — and never `CRED_PERSIST_ENTERPRISE`, which requires domain policy we don't ship). `UserName` is set to the same string as the target so Credential Manager's detail view is manageable.
  - `delete(target: &str) -> Result<(), UsageError>` — **idempotent**: a `FALSE` return followed by `GetLastError() == ERROR_NOT_FOUND (1168)` collapses to `Ok(())` so the Settings "Sign out" affordance never errors on a no-op. Any other Windows failure surfaces as `Shape(target, GetLastError)`.
  - `cfg(windows)` only. Non-Windows callers see `NoCredential(...)` from their `cfg`-gated helpers instead.

- **Known targets** (extend-only — never delete from this list without a migration ticket):
  - `gemini:antigravity` — written by older Antigravity CLIs, read-only here. Current CLI (1.2+) refreshes `<agy_dir>/antigravity-oauth-token` instead and leaves this target stale; the Usage Meter prefers the file, then this keyring, and retries the alternate source on HTTP 401/403.
  - `buildmesh:<profile>:provider-account:<account id>` and `buildmesh:<profile>:minimax-api-key` — a provider account's API key and the deprecated flat MiniMax key, written by `preferences::secrets` (issue #830). The blob is the key as UTF-8 text. `<profile>` is the app-data directory's leaf, i.e. the bundle identifier, so the stable and dev builds (same OS user, one vault) never read or delete each other's keys. Never rename either segment without a migration: the entry name is the only link from an account to its key.
  - `buildmesh:<profile>:subq-api-key` — the SubQ API key for the opt-in SubQ Snap Circuit classifier (issue #3070, ADR 0070), written by `preferences::secrets` from `AppPreferences::subq_api_key` under the same rules as provider account keys. It is not a provider account, so the on-disk notice below does not report it.
  - `opencode:console` — retained for the legacy Buildmesh Console account flow (issue #956). Persisted blob is JSON `{ access_token, workspace_id, refresh_token, expires_at, server_id }`. Go usage now reads the native CLI credential described above; this blob does not authenticate the meter.

- **Provider API keys** (`src-tauri/src/preferences/secrets.rs`, issue #830) are ordinary `api_key` / `minimax_api_key` fields in memory and never fields on disk. `storage::write_to_disk` calls `secrets::externalize` (store each key, blank the ones the store accepted, delete the entry of a cleared key or removed account); `storage::read_state` calls `secrets::hydrate_json` through `recovery::classify_with` **before** the read-time migrations, because ADR-0025's migration creates a pairing only for an account that has a key. Rules a change must keep: a key leaves the file only after the store accepted it (no store means it stays in the file, never lost); a key present in the file wins over the stored one (hand edit, restored backup); a file from an older build is scrubbed in place on first load (`secrets::scrub_file`: only the secret fields change, no shape migration and no fabricated backup, preserving the read-never-persists rule), and so is its `.bak`; a recovery reset deletes nothing; a full-fidelity bundle (`state_recovery::build_bundle`) inlines the keys back through `secrets::with_keys_inlined`. Non-Windows builds have no store, so keys stay in the file. Tests use a per-thread in-memory vault (`secrets::test_support`), so they never touch the real Credential Manager; the OS wrapper has its own round-trip test that skips where Credential Manager is unreachable.

- **In-app notice when the fallback is active** (issue #2154). `preferences::secrets::account_ids_with_keys_on_disk` reads the **raw files** — `preferences.json` and its `.bak` — and returns the account ids whose `api_key` is still a non-empty string there; `resolver::provider_accounts_with_keys_in_preferences` re-exports it and `commands::preferences::get_provider_accounts_with_preferences_keys` puts it on the wire. `AccountsPane` passes each id to `AccountCard` as `keyInPreferences`, which renders a warning `InfoTip` (an amber "!" with the message on hover) beside the account name, outside the row's expander. Two rules a change must keep: it reads the files rather than the hydrated `AppPreferences`, because after `hydrate` a key from the file is indistinguishable from one from the store — that is the whole question; and it is deliberately **not** a field on `ProviderAccount`, which is both the persisted shape and the wire type, so a storage-location flag there would be written into the very file being reported on. The deprecated flat `minimax_api_key` is reported against the `minimax` account only when that account has no key of its own, matching the fold `resolver::accounts::provider_accounts` applies.

- **Operator commands** for diagnosing drift:
  - `cmdkey /list | findstr antigravity` — confirm the legacy `gemini:antigravity` keyring target is present (metadata only; does not dump the blob).
  - `Get-Content $env:USERPROFILE\.gemini\antigravity-cli\antigravity-oauth-token` (or `$env:GEMINI_HOME\antigravity-cli\antigravity-oauth-token`) — inspect the live CLI oauth file; redact before pasting. Compare `token.expiry` against the keyring blob when the Usage Probe drops Antigravity.
  - `cmdkey /list:buildmesh:*` — list the stored provider API key entries for every profile (metadata only; the entry name carries the profile and account id, never the key).
  - `cmdkey /list:opencode:console` — read the current blob's user/credential metadata without dumping bytes.
  - `cmdkey /list:buildmesh-test-*` — find any leftover test credentials from a failing test that didn't clean up. Each unit test uses a uuid-suffixed target name so collisions are vanishingly rare.

- **Pitfalls** — each caught by an iteration of real bugs:
  1. **`GetLastError` is mandatory after a `CredDeleteW` FALSE return.** Microsoft conflates "didn't exist" with "real failure" by returning FALSE for both, so a TRUE-only check would shadow the idempotent revoke the Settings UI relies on.
  2. **`from_raw_parts` requires non-null even for length 0.** Guard with `if cred.credential_blob.is_null() || cred.credential_blob_size == 0` to avoid UB on a freshly-written credential whose blob pointer hasn't been allocated.
  3. **`CRED_PERSIST_SESSION` is wrong for OAuth tokens.** A credential with this flag is gone after logoff — fine for session-only secrets (the kind cwrap adapters carry), wrong for a long-lived refresh token.
  4. **Keep legacy blob fields round-trippable.** `services::opencode_oauth::parse_opencode_console_full_credential` retains `access_token`, `workspace_id`, `refresh_token`, `expires_at`, and `server_id` for legacy Console commands. `parse_full_credential_round_trips_all_five_fields` pins this record. These fields no longer select or authenticate the Go Usage Meter.

## Agent runtime PATH on macOS and Linux

Finder and Dock launches can inherit a minimal PATH even when discovery finds
an agent in an NVM version directory. An absolute agent path alone does not
help a `#!/usr/bin/env node` entrypoint find its runtime.

For native Unix PTY and background agent launches, `agent::spawn_environment`
prepends the resolved executable's directory to the child's PATH. This lets
the agent use its sibling runtime, including the Node version that owns an NVM
install. Inherited PATH entries remain after it; the app's own environment is
unchanged. Bare command names and relative executable paths retain their
inherited PATH. Windows and cross-runtime launches keep their existing
environment handling.

## Agent Spawning on Windows

The selected adapter owns both advertised capabilities and launch construction.
Its immutable `HarnessDescriptor` is authoritative; `capabilities_for` derives
the wire descriptor used by the Spawn Menu, configuration validation and generated
catalogue. Add or change a capability in the adapter's declaration. Attention-hook
installation derives from `attention_capability`; effort support and permission
defaults derive from the declared vocabulary and modes.

Production calls `AgentProvider::prepare_launch` through the selected adapter.
Adapters reuse private shared option assembly and own harness-specific routing
arguments and environment changes. Routing resolves the pairing, credentials,
executable and runtime; `spawn_environment::wrap` owns OS process arrangement.
Launch output carries concrete environment removals and assignments, including
Anthropic's shared backend-reset list.
Codex's adapter supplies its profile flags, fallback model, scoped credential
and login home. Session preparation remains adapter behavior, including OpenCode
2's native session/fork API and Cline's self-assigned identities.

Launch tests cross this dispatched interface. The characterization fixture in
`agent/spawn/fixtures/harness-launch-contract.jsonl` pins option ordering and
environment policy across all adapters, platforms and session modes; command
tests additionally cover OS wrapping and resolved routes. Argument tests do not
establish acceptance by an installed CLI.

The shell a provider spawns through is **adapter-owned, and deliberately not
enumerated here**. Each harness adapter's `spawn_recipe`
(`src-tauri/src/agent/provider/adapters/<id>.rs`) sets `SpawnRecipe::windows_shell`,
and `spawn_environment::wrap` consumes that value. macOS and Linux always spawn
`Direct`, so only the Windows arm of a platform match can differ.

The common arms have one table, `provider::shell_for` (`Cmd` on Windows, `Direct`
elsewhere), which the `.cmd`-shim adapters call instead of restating the match
— seven identical copies existed before issue #2235. An adapter with a real
reason to differ keeps its own function and documents it: Codex's `shell_for`
returns `PowerShell`, and `anthropic` declares no value at all (see below).

The three values exist for three structural reasons, which is the part worth
remembering:

- `Cmd` — the provider binary is an npm `.cmd` shim, which `CreateProcess`
  cannot execute directly. This is the common case, and it is why adding a
  `.cmd`-shimmed harness needs no other change.
- `PowerShell` — the provider's own binary needs ANSI output to propagate.
  This is the rare case: find the current holders with
  `rg -n "WindowsShell::PowerShell" src-tauri/src/agent/provider`.
- `Direct` — the provider ships a native executable. The plain terminal
  harness is one of these: it *is* the terminal, so there is nothing to wrap.

A Windows-runtime node whose directory lives in WSL spawns with a UNC current
directory, and **cmd.exe rejects one** — it silently starts in `C:\Windows`
instead. `Cmd` answers that with its own `pushd`, which maps the share for the
lifetime of that shell. `PowerShell` has the same problem for a different
reason: it cannot run a `.cmd`/`.bat` shim at all, so it delegates to
`cmd.exe /c` and lands straight back on the rejection. So when the spawn is a
batch shim in a UNC directory, the PowerShell arm runs *inside* cmd's `pushd`:
`cmd.exe /d /c <temp-batch.cmd>`, where the batch `pushd`s the directory quoted
in the file, with `%` written as `%%` to prevent batch expansion. A short
`-EncodedCommand` loader reads a companion UTF-8 PowerShell script through .NET
and invokes it as a script block. The original script retains the single-quoted
harness arguments, including multiline and Unicode prompts. Literal quoting
doubles ASCII and smart apostrophes because PowerShell recognizes both as
string delimiters. Using a script block avoids introducing a `-File` execution
policy requirement.

The full encoded spawn script must not occupy a batch line: UTF-16LE plus
Base64 expands ordinary text to about 2.7 times its length, so an otherwise
valid launch can cross cmd's 8,191-character batch-line limit. The mapped path
budgets the loader's line and the actual harness command separately. A batch
shim's child command still has cmd's 8,191-character limit; direct processes
and unmapped encoded PowerShell launches retain the Windows process budget.
The temporary `.cmd` and `.ps1` files share a random stem and are reclaimed by
the stale-file sweep. The loader sets `$ErrorActionPreference = 'Stop'` for the
read and invocation, including the companion script, so PowerShell errors
abort the launch. Native child exit codes propagate through the loader.

The decision is taken from the command and never by probing the filesystem: on
the `WindowsInterop` arm Buildmesh runs on the Linux host, so a Windows path is
not on a filesystem it can see and a probe would silently decline. A `.exe` or a
bare stem is launched by PowerShell itself and never reaches cmd.exe, so it
needs no mapping — which also leaves a drive-letter directory, a `.exe`, and a
bare stem on today's behaviour, and keeps any host PowerShell execution policy
out of the picture entirely.

The `Cmd` arm does not put its harness arguments on cmd.exe's outer process
command line. `cmd_command_line` quotes the executable and each argument with
doubled internal quotes (`""`) and doubled backslashes before quotes or the
closing quote, puts that complete line — including the UNC `pushd` when needed —
in `BUILDMESH_CMD_LINE`, and launches
`cmd.exe /d /s /c %BUILDMESH_CMD_LINE%`. portable-pty's own serialisation uses
backslash-escaped quotes, which cmd.exe does not treat as escapes: a quote ends
cmd's quoted region and a following `<`, `>` or `&` becomes an operator (node
8542's Mesh setup prompt failed at `<BUILDMESH_SETUP_TOKEN>` for that reason).
cmd.exe expands the variable in one pass, so `%` in the prompt stays literal, and
its quote state stays paired across the doubled quotes. A `.cmd` shim then
forwards `%*` and the final CRT argv parser decodes the quotes and backslashes.
The expanded line is budgeted against cmd's 8,191-character limit, and the
variable is inherited by the agent; on `WindowsInterop`, `apply_wsl_env` adds
`BUILDMESH_CMD_LINE/w` to `WSLENV` so it reaches the Windows PowerShell and
cmd.exe processes. The regression
`agent::spawn_environment::tests::cmd_shell_delivers_quoted_prompts_with_cmd_metacharacters_to_the_agent`
runs a setup-style prompt with quotes, angle brackets, `%PATH%` and Unicode
through both native and interop Cmd launches; `cmd_shell_quoting_doubles_quotes_and_preserves_backslashes`
pins the escaping helper.

Two mechanical traps in that mapping, both learned the hard way:

- **The directory must never appear on a command line.** portable-pty quotes an
  argument only when it contains whitespace or a quote, so `&`, `|`, `<`, `>`,
  `^`, `(`, `)` and `%` in a node's directory reach cmd.exe bare, where cmd
  treats them as operators — a node in `R&D` would run whatever followed the
  ampersand. Quoting inside the argument is not available either, because
  portable-pty escapes a `"` inside an argument, so a pre-quoted path arrives as
  `"\"<unc>\""` and `pushd` rejects the line with *The filename, directory name,
  or volume label syntax is incorrect.* The PowerShell mapping therefore runs
  from a one-shot batch file with the directory quoted and percent signs
  doubled, so the command line carries the batch file's own path. The `Cmd` arm
  keeps the directory out of portable-pty's argv by quoting it inside
  `BUILDMESH_CMD_LINE`.

On `WindowsInterop` both temporary files need a **Windows-visible** directory
(`std::env::temp_dir()` on the Linux host is the guest's `/tmp`). The batch
carries the node directory itself, so mapping does not depend on forwarding a
directory variable through `WSLENV`. A failed `pushd` aborts before the harness
runs.

The same split governs the batch file's own path: written through the host
spelling of a Windows directory (`/mnt/c/...`), because that is how Linux opens
it, but handed to `cmd.exe` in the Windows spelling (`C:\...`), because that is
how Windows resolves it. `windows_cli_home` returns the host spelling — correct
for opening a file, wrong for telling Windows where it is.
- **Only a mapped spawn drops its working directory.** Handing cmd.exe the UNC
  anyway prints *Defaulting to Windows directory* and makes a correct spawn look
  broken. But `Direct` never establishes a location, and PowerShell running a
  `.exe` or bare stem neither `pushd`s nor `Set-Location`s — suppressing the cwd
  for those arms makes `portable-pty` fall back to `USERPROFILE` and opens the
  agent in the home folder. All three sites read one decision,
  `maps_directory_with_pushd`, because they have to agree.

Read the adapter rather than trusting any list, including this one; a per-adapter
table rots silently as adapters are added, which is why the adapter is the only
place that decides and its own unit test is what pins the value.

The Claude-backed family does not declare its own value at all:
`adapters/anthropic.rs` delegates to `claude_direct_recipe(platform)` in
`src-tauri/src/agent/provider/mod.rs`, which pins `Direct`, so a new
Claude-backed adapter inherits the right shell instead of restating it.

Claude-backed launches pass initial prompts as `-- <prompt>`, which starts the
first interactive turn. `--prefill` only stages a draft awaiting Enter. The
shared adapter applies this to PR reviewers, PR and issue probe launches,
handovers to new nodes, and prompted creates, including saved provider routes.
The option terminator keeps a selection starting with `-` out of CLI option
parsing. Launches without an initial prompt still open an idle composer.

Antigravity's `--prompt-interactive` also runs its prompt as the first turn
(verified live against agy 1.5.32: the prompt was answered with no Enter
sent). Before agy declared it, Circuits treated that turn as a staged draft:
the Prefilled readiness gate waited for the echoed prompt plus quiet output,
which arrives only when the turn ends, then sent up to three Enters to an
empty composer. With no acknowledgement the step parked Unverified and the
node was marked awaiting input while the agent was working or waiting on
background work (node 8488, run 1389); a turn longer than the 300-second
readiness budget failed as "startup did not become ready" instead.

The adapter's `prefill_auto_submits` declares this submission behavior to
`initial_prompt_delivery`. Circuit launches use `AutoSubmit` to carry the
prompt in `SpawnIntent::Loop` without scheduling the staged-prefill Enter
watcher or injecting it again through the PTY. Harnesses that stage a draft
retain `Prefill` and its readiness watcher; prompts requiring live PTY delivery
retain `InjectAfterSpawn`.

### Launch permission modes are adapter-owned, not a Buildmesh policy

`spawn_recipe` is bare of approval flags (issue #2151): no adapter keeps a
hidden unattended argv. The effective permission mode — the stored
per-harness Settings default, else the harness's unattended default —
contributes the harness's own flag(s) in `default_prepare`
(`AgentProvider::permission_args`), spliced at the front of `base_args`
exactly where the base recipe used to carry them (behind a leading `resume`
subcommand token for `spawn_recipe_for_resume` adapters, so today's argv
order is preserved byte-for-byte). The descriptor the Settings card renders
(`permission_modes`, `default_permission_mode` on `HarnessCapabilities`)
comes from the same adapter methods, so the UI and the argv cannot disagree;
`capability_recipe_coherence` pins the agreement per adapter. The Spawn Menu
does not display the mode, although `effective_permission` is still stamped on
`ProviderInfo` rows. Harnesses with no flag expose no modes, and mcode's Full Access
is a singleton mode (a `config.yaml` pin, not argv). Static descriptors such
as the attention launch mode describe the unattended launch: a harness
switched to prompt mode in Settings can raise approval prompts. The orchestrator's
sandbox toggle and the attention-hook trust bypass are separate controls and
stay in their own layers.

The binary the shell invokes is the absolute path discovery resolved, not a
bare stem. A GUI-launched app (Finder/Dock on macOS, Start Menu on Windows)
inherits a restricted process `PATH` that omits user-managed directories
(`~/.local/bin`, Homebrew, Node manager shims, npm prefix bins), so spawning
`claude` by name fails even when the picker offered it. Detection
(`src-tauri/src/agent/detection.rs`) therefore searches those directories in
addition to `PATH` and records the resolved path on
`HarnessProfile.executable`. The launch router
(`agent::launch_routing::prepare` and `prepare_snapshot`) threads that path
onto the routing (both `Native` and `Environment`), and re-resolves the
adapter's recipe stem through the same enriched search at spawn time when the
profile carries none (config-dir-only installs, custom profiles).
`agent::spawn::command::build_spawn_command_prepared` consumes the routing's
resolved path without further lookup, keeping command composition pure and
unit-testable. On Windows only `PATHEXT` extensions resolve a bare stem, so an
unrunnable extensionless npm shim is never recorded. WSL guests and
Windows-interop spawns are exempt from host-side resolution: the guest login
shell (WSL) or the Windows side (interop) resolves the stem in its own
runtime, since a host-resolved Linux path is not valid input to PowerShell.

### Spawned agents never inherit the launching Claude Code session

A Claude Code session exports a set of markers into the environment of every
process it spawns, so each can tell it belongs to *that* session. When
Buildmesh itself was launched from such a session's shell — an agent running
`scripts\run-dev.ps1` for `/use`, `/verify` or `/verify-ui` — the app inherits
the whole set and would otherwise hand it straight back to the agents it spawns.
`CLAUDE_CODE_CHILD_SESSION` is the damaging one: the spawned Claude Code reads
it, prints `Transcript saving is off - inherited CLAUDE_CODE_CHILD_SESSION
marker`, writes no transcript, and every transcript consumer downstream (a
Circuit's first gate, session recovery) then parks on a file that will never
exist. The rest leak the launching session's identity and, for the messaging
token and socket, its credentials into another agent process.

`agent::spawn_environment` therefore scrubs them on **both** spawn paths, and
`CLAUDE_SESSION_MARKER_ENV_VARS` is that single list:

- `wrap` — every interactive PTY agent — clears them alongside
  `pty::strip_git_env_vars`.
- `background_command` — the pipe-based launches (session naming, circuit
  classifiers) — clears them too. Those build a `std::process::Command` rather
  than a `CommandBuilder`, so they are a second instance of the same leak, not
  a variant of the first.

Two things make this a list rather than a `CLAUDE*` prefix rule, and both are
load-bearing. First, Buildmesh sets `CLAUDE_*` variables **on purpose** —
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` for the MiniMax naming side-channel
(`provider_conf::minimax_backend_env`), `CLAUDE_CONFIG_DIR` for the Windows
sandbox — and a prefix rule would silently undo all three. Second, the scrub
runs *before* the harness environment policy, so a deliberately-set value is
layered back on afterwards by `agent::spawn::command`; deliberate wins by
ordering, not by having to be excluded from the list.

`scripts/run-dev.ps1` and `scripts/run-dev.sh` clear the same names for the dev
launch only, so agent-driven runtime checks behave like a user's own launch.
That is defence in depth for the paths the in-app scrub cannot reach, not a
substitute for it: the scrub is what fixes a *shipped* app a user launched from
a Claude Code terminal, which no script can help with.

Read `CLAUDE_SESSION_MARKER_ENV_VARS` before adding a variable: a new marker
Claude Code exports belongs there, and its own test asserts none of the
deliberately-set names above ever drift in.

## Harness hook config documents

OpenCode selects its managed project override through `OPENCODE_CONFIG` in
the adapter's `launch_environment`. OpenCode 2.0.25 and later also use that
override to block auto-discovery from importing the retired OpenCode 1 hook at
`.opencode/plugins/buildmesh-attention.js`. The adapter uses the cached CLI
version to select the policy action accepted by that release.
`new_session_id` supplies its `ses_` vocabulary. The blocking `prepare_session`
seam runs before command construction and uses a private session API to apply
the model (including an optional `#variant`) or fork a regenerate. A returned
fork id is persisted before argv is built. `model_override_via_session_api` keeps `--model` out of the full TUI;
`background_model_args` retains the separate `run` CLI contract. Both launch
paths call adapter-owned executable validation. The API adapter escapes JSON
for Windows PowerShell's native argument marshaller and encodes cmd
metacharacters as JSON Unicode escapes before crossing an npm shim.
OpenCode refuses an effective Mesh
sandbox request before API preparation, respecting the developer feature gate.
Version results are cached by executable path, modification time and size.
Discovery and launch share one compatibility rule: the harness requires a
known major of 2, so a known 1.x executable and an unknown probe result are
both withheld. The legacy `opencode` harness id resolves to this adapter when
reading existing rows; there is no V1 adapter.
OpenCode discovery prefers the npm CLI's `opencode2` alias before the shared
`opencode` stem. The alias still passes the deferred major-version gate;
installations exposing only `opencode` keep the shared-stem fallback.
Frozen launches can validate their saved native OpenCode executable through
the same cached major gate before deferred detection publishes it. This probe
runs in the spawn pipeline's blocking snapshot-resolution step; menu and edit
resolution do not start a CLI. Missing binaries,
unsupported runtimes and known major mismatches still fail.
Ordinary resume looks up its saved identity and creates it only on
`SessionNotFoundError`, so a failed first create does not strand that node.
See [ADR-0050](../adr/0050-opencode-major-version-isolation.md).

Deferred major-version detection publishes preferences and the detection epoch
before emitting `provider-list-changed`. The frontend stream evicts the cached
IPC provider-list promise before notifying menu consumers, so an initial list
fetched while the CLI probe is pending cannot keep OpenCode hidden.

Every adapter that injects a Buildmesh entry into a harness config does the same
three things: read the user's document, merge Buildmesh's own entry into it, and
persist the result without losing the user's content.
`src-tauri/src/agent/managed_config.rs` owns the read and the write for every
adapter that uses it, plus the merge wherever the document's shape fits one of
the two shared upserts. How much each adapter shares follows its document.

Above those primitives, `src-tauri/src/agent/attention_hooks.rs` owns the
attention-hook orchestration once (issue #2525): read, build the expected
entries, compare, upsert, write atomically and report whether anything changed.
AGY, Claude Code, Command Code, Cursor and Grok declare their JSON shape — file, root key,
event list, matcher rules, handler shape and ownership anchors — as a
`HookProvisioningSpec`; Kimi declares the TOML shape through the same
`provision_attention_hooks` entry point, so a caller does not know which format
its harness writes. The entry point takes the directory holding that file, which
is the project's config directory for a workspace harness (`.cursor`, `.claude`,
`.agents`) and the harness's own global config directory for Grok, Kimi and Command Code,
whose hook files live outside the project. The module also owns the idempotency
comparison — including a missing required root entry such as Cursor's
`"version": 1`, which is persisted even when the events already match — and the
unreadable-file wording, so a policy fix lands once instead of once per copy.

Claude Code, Command Code, Cursor, Grok and mcode share all three: their entry is a member of
an array of handlers or matcher groups, which is what `upsert_entry` and
`upsert_matcher_group` are for. AGY, Muse and the workspace-trust stores share
the read and the write but merge in their own way, because their entry is not a
member of a handler array — AGY owns one whole namespace key, Muse sets a
decision value keyed by workspace, and a trust store appends a path to a list of
values. Cline and OpenCode share only the writer: a hook script and a pure
plugin template have no document to parse and no user entries to preserve. Kimi
shares the refusal and the writer, because its config is TOML and its
`config.yaml` permission pin is a surgical single-line edit rather than a
round-trip. Codex shares only the writer, and only on its native arm.

**What the shared module owns.**

- `atomic_write` is the single temp-file-then-rename writer for these config
  documents. The temp file is a sibling of the target (the rename must stay on
  one volume) named with the process id and a per-process counter, so two
  concurrent provisions — or two `rust-test-shards` binaries writing the same
  directory — can never land on one name. On unix it is created `0o600` and the
  rename carries that onto the target: `File::create` would inherit
  `0o666 & !umask`, which would have widened `.claude/settings.local.json` inside
  the user's own repository among others. On Windows the rename is refused with
  `ERROR_ACCESS_DENIED` while another writer replaces the same target, so the
  replace is retried for a bounded, jittered window; each attempt is still one
  atomic rename of the same temp file, so a reader sees one writer's complete
  payload (issue #2626).
- `read_document` treats a missing file as an empty document and refuses a
  malformed one through `refuse_malformed`, **one** wording for every harness and
  every format. Before issue #2235 that answer had drifted: AGY reported
  `invalid agy hooks.json …` where Cursor and Grok reported
  `refusing to overwrite malformed …`, on the same corruption, in the same user
  session. A file that cannot be read at all is a different failure and keeps
  its own wording — an adapter whose tests pin it (AGY's non-UTF-8 and
  directory cases) branches on `DocumentError::is_malformed`.
- `Document` carries whether the user's file ended in a newline, so a rewrite
  restores it instead of turning a hand-edited file into an unrelated diff.
- `carries_anchors` is the single ownership test: an entry is Buildmesh's when
  its stored command carries every marker the adapter declared. It decodes a
  `powershell.exe -EncodedCommand` line first, because the WindowsInterop relay
  base64-encodes the callback and an undecoded match would make a re-provision
  append a duplicate of our own hook instead of replacing it. For Claude Code
  and Grok that decode widened their predicates, which did not decode before
  #2235: a WindowsInterop-installed config is now recognised as ours and updated
  in place rather than duplicated beside a stale copy. Cursor and mcode already
  decoded, so theirs is unchanged.
- `upsert_entry` and `upsert_matcher_group` are the two merge shapes. Both
  report whether anything changed, which is what lets a re-provision skip the
  write entirely (issue #886's no-spurious-mtime invariant). Neither appends into
  a matcher group the user already filtered on — that would silently scope our
  hook to the tools they filtered.
- `root_object` / `object_entry` / `array_entry` reject a valid-JSON value of
  the wrong shape and name it (`got Array`), so a rejection points at the key
  the user has to repair.

**What stays with the adapter**, and must not be generalised away: which file,
which events, which handler shape, and which markers make an entry ours. Those
markers are what identify an already-installed config as Buildmesh's, so
changing one would stop Buildmesh recognising its own prior installs and append
a second copy instead of updating it.

Two shapes stay outside the module because only one harness has them. Codex
writes through the guest CLI on WSL (`read_runtime_files` / `write_runtime_files`,
a `wsl.exe` round-trip rather than a local rename) and *retires* Buildmesh's
entries by stripping them — a removal the merge does not model; its native arm
still uses `atomic_write`. Codex's `materialize_native_profile_at` is also a
separate temp-and-persist writer: it writes the Codex *profile* home rather than
a hook document, sets its own `0o600` on unix, and cleans up legacy profiles
afterwards.

## Saved Spawn Configurations

Native model discovery runs through the selected harness installation. Claude
Code sends a streaming initialization request without submitting a prompt. The
Windows Interop wrapper escapes embedded quotes in the probe's JSON arguments
for Windows PowerShell 5. The editor uses Claude's effort metadata for listed
models and the harness defaults for inherited or unlisted models. Grok and
Command Code return model IDs and use the existing harness-wide effort choices.
Catalog discovery caches successful results and retries after failures.

Reusable initial prompts are independent of Launch Configurations. The desktop
project Spawn Menu opens `PromptLibrary` inside `CanvasSpawnMenu`; built-ins
live in `src/lib/promptLibrary.ts`, while user prompts live in the profile's
`AppPreferences.saved_prompts`. `preferences::prompt_library` validates and
mutates individual prompts through `PreferencesStore::try_update`, preserving
other preference writes. The three prompt-library commands offload disk work.
Older preferences acquire an empty collection during read migration. Frontend
drafts never replace that collection from a stale snapshot after a mutation.
Launches use `selectProviderForMesh`, forwarding the edited initial prompt,
configuration, login and worktree choice. Its optional creation callback retains
the created node in the dialog. A failed launch offers Retry launch with the
current prompt on that same node and its frozen configuration. A successful
request can close only the dialog instance it started in. Prompted launches
exclude Terminal from the picker; the
backend retains the authoritative initial-prompt capability check.

Companion's AI Assistant selection lives in Provider defaults and uses the
same `backgroundInferenceOption` UI decoration and `agent::background::resolve_plan`
backend validation as auto-naming. The selection is stored in
`companion.launch_configuration`, falling back to the app default and then
Claude Code. Its runner honors adapter prompt transport and final-answer
decoding on every inference step, with a distinct result file per step.
On Claude Code one process serves the whole task and later steps send only the
new tool result; see [token efficiency](token-efficiency.md).
If that process fails, the one-shot retry also runs the user's Claude Code
hooks again. Assistant replies retain their 256 KiB bound, measured on the
decoded answer; naming and classification retain
the shared decoder's 4 KiB default. Companion settings writes apply supplied
fields atomically, so changing its inference configuration and spawn limit
from separate settings panes preserves both edits.
See [ADR 0045](../adr/0045-companion-cli-tool-boundary.md) for fleet tool ownership.

Model-reference syntax belongs to the harness adapter through
`AgentProvider::validate_model_override`. Configuration and harness-default writes
invoke it after normalization; interactive command composition and background
launch resolution check the final model again. This catches Circuit overrides
and stored snapshots that bypass save validation. MiniMax Code restricts
`provider/model[#variant]` identifiers to ASCII letters, digits, `.`, `_` and `-`,
also accepting the native `custom_provider:` provider prefix for BYOK models, so
Windows Cmd cannot split or expand the reference. Syntax validation does not
prove account availability or CLI-version compatibility.

The desktop configuration submenu is a side flyout of the harness row it was
opened from. It opens to the right of that row, keeps the row's top line, and
scrolls inside its own cap instead of growing past the viewport; it opens
above the row only when there is no usable room below it. The row is the
anchor, so an anchor that has lost its layout keeps the last placement rather
than being re-measured at the viewport origin: a replaced row leaves the
submenu where it was instead of stranding it in the corner of the screen. The
anchor's edges are clipped to the viewport, so a row that is only partly
visible at a scroll boundary no longer hands the submenu room past the
viewport edge. The placement follows the panel's content size, because the
editor owns its own draft state and can add or remove fields — a routed
provider adds endpoint fields — without changing any of the submenu's props.

The shared editor discloses its advanced inputs instead of laying the fields out
in one continuous form. The raw values — the extra arguments passed to the
harness command line, and the custom model reference a `Custom model…`
selection needs — live behind one `Advanced options` disclosure; the
endpoint, the model choices and the verification action stay visible outside
it, because a route that needs them still needs them filled in. The
disclosure opens by itself when the edited configuration already carries an
advanced value, and it stays open while the custom model input is required,
so a required field does not sit behind a closed section. The disclosure is a
frontend presentation concern: it changes no stored configuration, no
capability rule and no wire type.

`preferences::spawn_configurations` owns named, capability-validated launch overrides scoped to one Spawn Option. Configurations live in application preferences; the backend menu includes each option's saved choices for mobile, while desktop management reads the same collection through IPC. Per-harness drag-and-drop reordering (`reorder_spawn_configurations` / `POST /api/launch-configurations/reorder`) refills only the slots occupied by the supplied configuration ids within that harness inside `AppPreferences.spawn_configurations`, keeping other harnesses and unmentioned recipes (such as recipes hidden under another Codex login) in place, ignoring duplicates, unknown ids, and cross-harness ids, and emitting `provider-list-changed`. `agent::provider_menu::order_proxied_children` sorts bare Proxied Provider route rows only so saved Launch Configurations retain their user-set order everywhere. Both `SpawnConfigurationMenu` (inline flyout drag handles that lock submenu hover switching — including leading actions — while dragging) and `LaunchConfigurations` (grouped per-harness drag lists in Settings and mobile `ProviderPicker`) share a transport-scoped serialized reorder coordinator (`getLaunchConfigurationReorderCoordinator`) that outlives individual mounted surfaces — so closing a flyout or Settings never drops queued writes or lets reopened surfaces race in-flight writes. The coordinator preserves subset reorders in FIFO order across distinct Codex login filters (coalescing only when a newer reorder is a superset of trailing queued operations for that harness), composes in-flight and queued overlays in order on reopen, rolls back only failed non-superseded slices, and guards list reads against stale snapshots by converging via a trailing read (immediately if the queue already drained, or on drain when writes are still pending). The shared editor creates and edits configurations from Settings and spawn menus. Launch targets include unattached credentialed providers; saving a new route and recipe uses one preference transaction. Draft verification resolves the selected model without persisting the draft; verification records distinguish endpoint/model/runtime so checking one recipe does not replace another model's proof. Provider model metadata is independent of tier remaps, and allowed efforts intersect provider/model/surface metadata with harness capabilities. New-node creation commits the selected snapshot in `agent_nodes.spawn_configuration` in the same transaction as the node. Explicit per-call overrides win; omitted native fields retain the mesh/application/native cascade, while proxy models default to their route and do not inherit native harness model/effort defaults. `preferences::harness_default_for` is where that exclusion lives — it takes the parsed `SpawnOptionId`, reads the harness half's map entry (native and proxied rows share one key), and strips model/effort for a proxied row — so the frozen-configuration resolver and the live `agent::spawn::launch` seam cannot drift apart. Permission mode stays: it is a harness-CLI flag, not an endpoint fact, so a proxied spawn still inherits it. A resolved proxy model reaches Codex as a single `--model`: `agent::spawn::command::build_spawn_command_prepared` folds the routing descriptor's model into the resolved config before `default_prepare` composes the recipe, so the adapter remains the single owner of the model flag and the orchestrator layer adds only `--profile` and the reasoning `-c` keys. The fold is load-bearing in both directions: the generated `<profile>.config.toml` carries only `model_provider`, so an empty cascade model would leave Codex on an OpenAI model against a foreign endpoint, and a second occurrence is rejected by the CLI as a repeated argument. Resume reads the snapshot, not the editable preference. A provider change cannot reuse another Spawn Option's snapshot.


For scoped project launch directories, use `env::node_working_path`; checkout
ownership and Git watcher identity use separate helpers. See
[Agent Node worktree support](agent-nodes.md#worktree-support-git2-based).

### Desktop Spawn Menu ownership

`GroupedProviderMenu` owns harness ordering, keyboard navigation, availability,
Harness Login selection and saved Launch Configuration flyouts. Typing in the
search field or from a browse row filters the caller's Spawn Options by harness,
recipe, and login labels. Results retain their harness and login context and the
menu's order. Arrow keys, Home and End move through results, Enter picks the
highlighted choice, and Escape clears the search before dismissing the picker.
A pick dismisses the flyout it came from, including a login level above it, and
returns focus to its harness row; an inline picker stays so the choice can be
revised. Unavailable matches show their reason. The empty state links to Launch
Configurations in Settings. The default `spawn` mode offers logins wherever
the shared menu is used. Context adapters own placement and the action performed
after a pick:

| Context | Adapter | Shared menu behavior |
|---|---|---|
| Mesh sidebar, Issues, Pull Requests and Prompts Probes | `SpawnButtonCluster` / `ProviderDropdown` | Harness → login → configuration; the main half shows the resolved default's mark and forwards configuration and login to node creation |
| Canvas, command palette and PR reviewer dialog | `CanvasSpawnMenu`, `PrReviewerSpawnDialog` | Same selection ladder in a dialog |
| Automated review loop | `AgentReviewButton` | Same ladder; excludes Terminal and decorates incompatible reviewers, including loaded recipes |
| Regenerate in sidebar or node header | `RegenerateProviderMenu` | Adds Current to the shared navigation; explicit alternatives replace the launch plan |
| App/Mesh defaults and Circuit editor | `SpawnOptionPicker` (`settings` mode) | Persists a harness or saved configuration id; a saved configuration can pin a login |
| Archived resume | `SpawnButtonCluster` (`resume` mode) | Offers resumable native/provider routes; keeps the node's frozen login |

Current regenerates using the node's frozen configuration and login, including
when the original saved recipe was deleted. Selecting an alternative replaces the launch plan; regeneration forks the
conversation when the harness and login home are compatible, and starts fresh
when either changes. The replacement is validated before interrupting the process. `spawn_configurations::resolve_menu_selection` owns saved
configuration and login resolution for node creation and explicit replacement.
Review circuits freeze the chosen login into their reviewer launch snapshot,
so subsequent review rounds retain it.

Mobile web and Android retain their touch/native render adapters over the same
backend catalogue. Their sheets group choices by harness and login; forms use
platform selection controls. The HTTP adapters forward explicit login choices
through the desktop resolver. See [the phone Spawn Menu](mobile.md#the-phones-spawn-menu)
and [Android screens](android.md#screens-and-ownership).

## Harness Logins (more than one Codex or MiniMax Code subscription)

Codex keeps one signed-in ChatGPT account per `CODEX_HOME` and writes refreshed
tokens back to its `auth.json`, so swapping `auth.json` in place under a running
agent is unsafe. A **Harness Login** is therefore a whole home folder. MiniMax
Code has the same shape, with `MINIMAX_DATA_DIR` in place of `CODEX_HOME`; what
differs is in [MiniMax Code logins](#minimax-code-logins).
`preferences::harness_logins` owns the stored list
(`AppPreferences.harness_logins`); the default login is the runtime's ordinary
home, is never stored, and has the id `default`. Adding a login creates
`~/.codex-accounts/<id>/` and copies `config.toml` and `AGENTS.md` from the
default home once, never overwriting. Removing a login unpins every Launch
Configuration that named it and leaves the folder on disk.
`services::harness_logins` lists logins with their sign-in state (email, plan,
and the ChatGPT person and workspace ids decoded from the `auth.json` id token;
two logins with the same person in the same workspace are flagged as one
subscription) and runs `codex login` with that login's `CODEX_HOME`: no window,
the authorisation URL parsed from its output, the process tree held in a
Windows job, and one sign-in at a time because `codex login` listens on a fixed
local port. A sign-in older than 10 minutes is stopped the next time the login
list is read; closing Settings mid-sign-in leaves `codex login` waiting until
then, a new sign-in starts, or Buildmesh exits. The list polls the sign-in
before it reads any `auth.json`, because `codex login` writes `auth.json`
before it exits. A finished sign-in (and its error) is kept until
`cancel_harness_login_sign_in` dismisses it or another sign-in starts.

The login is chosen in one of two places. With more than one login the desktop
Spawn Menu shows a login submenu between the native Codex row and its
configurations (`HarnessLoginMenu`); a pick reaches `create_agent_node` as
`loginId`, and `spawn_configurations::with_login_pick` folds it into the
configuration (or, for defaults, a frozen default plan). A Launch Configuration
can also pin `login_id`; a pinned configuration appears only under its own
login, and an unpinned one under every login. Desktop spawn surfaces share this
submenu, including issue and pull request spawns, regenerate alternatives and
review circuits. Archived resume retains the frozen login. Mobile fresh launches
and built-in reviewers support explicit logins; without a pick, they use the
configuration's pin or the default.
`launch_configurations::resolve_plan` freezes the choice on
`ResolvedLaunchPlan.harness_login` (id, label and home), so resume keeps the
same account after the login is renamed. `launch_routing::prepare_snapshot`
carries the home as `PreparedLaunchRouting::Native { harness_home }`;
`launch_runtime()` hands it to trust provisioning and
`spawn::command::native_login_home` sets `CODEX_HOME` for the launch. A WSL or
Windows-interop launch with an additional login is refused
(`harness_logins::runtime_refusal`): the guest resolves its own home, and
running there would silently use the guest's default account. A Provider Route
signs in with its own key, so a routed configuration cannot pin a login.

Codex session discovery (`codex_session::sessions_dirs`) searches the default
home first and then every login home (native runtimes only) as one selection,
so an ambiguous fresh session split across homes stays ambiguous. The
transcript reader takes the first of those homes that holds the session id.

Usage follows the login. `commands::usage::get_provider_meters` reads each
additional login from its own `auth.json` only (never the environment API key or
the default home), caches it under its own usage identity, and keeps its
last-known reading under `codex@<id>`; the default login keeps the `codex` key.
`services::usage::logins::merge_login_rows` places the login rows after the
default Codex row and, once an additional login produced a row, labels every
Codex row with `ProviderMeters.login`, so the Usage tab and the mobile usage
list show one labelled meter per login.

### MiniMax Code logins

`preferences::harness_logins::LOGIN_HARNESSES` lists the harnesses with logins
and the folder and seeded files of each. Everything above applies to MiniMax
Code except:

- **Home.** `~/.minimax-accounts/<id>/`, selected with `MINIMAX_DATA_DIR`, which
  wins over `mcode --profile`. `McodeAdapter::prepare_launch` sets it and removes
  an inherited `MAVIS_DATA_DIR`. The attention plugin and the Full Access pin
  follow the login through `LaunchRuntime::harness_home`.
- **Environment.** A launch with an additional login also removes inherited
  `MINIMAX_API_KEY`, `MINIMAX_CN_API_KEY` and `MAVIS_ACCESS_TOKEN`, which `mcode`
  falls back to when the login has no credential of its own.
- **Seeding.** Only `AGENTS.md` is copied. `config.yaml` and `mcp.json` can hold
  the default account's API keys, so copying either could bill the wrong account.
  Do not add a file that can hold a credential to `seeded_files`.
- **Sign-in.** `services::mcode_login::prepare_sign_in` first runs
  `mcode provider list` when `config.yaml` is missing, because `mcode` writes that
  file on first use and Full Access is pinned only in an existing one. `mcode
  login` keeps an account that is already signed in, so **Switch account** runs
  `mcode logout` first; Settings asks before doing so. `mcode logout` signs out
  one region per run, so it is repeated until the signed-in regions stop
  changing. A run that succeeds and changes nothing does not block signing in.
  These commands run before the sign-in lock is taken, because the login list
  takes the same lock on every poll; the login is looked up again afterwards.
- **Region.** `mcode login` chooses Global or China itself. Settings has no
  region choice.
- **API keys.** A login set up only with an API key, not an account, reads as not
  signed in.
- **State.** `auth/<build>/<region>/<client>/auth-state.json` says whether the
  login is signed in. The older `auth/auth-state.json` counts only while no
  region has its own file. `mcode` stores no email or plan there, so the login
  shows only its name and state.
- **Reading sessions.** The transcript reader and the attention route search the
  default data directory, then every login directory including those of removed
  logins still on disk. A node's `Stop` settles it only when its session is
  found. The directory a session was found in is remembered.
- **Usage.** The MiniMax Provider Account meter reads an API key, so once an
  additional login exists the default login is read too, under
  `minimax@default`. `logins::merge_minimax_login_rows` puts that reading in the
  key's row, or keeps the key's row labelled "API key" while the default login
  has no current usage. Each login's access token goes to the quota endpoint
  `mcode` uses (`/v1/api/openplatform/coding_plan/remains`). `mcode` also sends
  `X-Group-Id`, looked up from an endpoint that accepts only requests signed by
  the MiniMax client; Buildmesh does not imitate that signature and omits the
  header. The endpoint accepted two real
  logins without it (2026-12-23). Tokens are never
  refreshed, because MiniMax rotates the refresh token and a second refresher
  would sign out a running agent; an expired one falls
  back to the last known reading, or shows the reason when there is none. With
  both regions signed in, `preferences/mcode-region.json` picks the one to read.

These facts were checked against `@minimax-ai/code` 0.9.2. A Provider Route to
MiniMax (Claude Code or Codex with a MiniMax API key) uses a Provider Account,
not a login; add a second key as a custom provider.

## The preferences store owns one profile's state

`preferences::store::PreferencesStore` is the owner of one profile's persisted
preferences. It is a clonable handle to **one immutable profile directory**,
and it owns everything about that profile:

- the **cached value** and the **revision** it was published at, together under
  one mutex — so a reader can never pair a value with another revision;
- the **write coordination** for the durable replacement — so a clone shares
  the same locks and the same cache;
- the **source identity** — the name a derived cache keys on, so an entry
  computed against another profile can never become a hit.

A store's directory never changes after construction: there is no path
setter, and `RwLock<Option<PathBuf>>` on a path that can be immutable is
avoided on purpose.

### Production and tests use the same implementation

The cache and the write lock are `std::sync::Mutex` in **every** build. There
is no `cfg(test)` fork of the storage semantics. Before this, the module held
process-wide `APP_DATA_DIR` / `CACHE` / `WRITE_LOCK` / `GENERATION` statics
whose test counterparts were thread-local `RefCell`s — two different
synchronization implementations of the same behaviour, so no test could
establish what production does, and a test that spawned a worker thread
silently read an uninitialized source.

The derived caches repeated that fork, and have been fixed with it:
`agent::launch_routing`'s routing cache and `agent::provider_menu`'s Spawn
Menu memo are one process-wide cache each, in every build. Isolation now comes
from the **key** — each memo is scoped to the preference source that produced
it — not from a different code path.

A test that owns its state constructs a store over a temporary directory and
passes the handle in (`preferences::tests::with_store`). It never mutates an
ambient global to achieve isolation: there is **no test-only ambient store**.
The free-function façade (`preferences::load`, `preferences::update`, …) remains
for the production callers that have not yet been given an explicit handle; it
delegates to the ambient store — the process-wide one installed at startup. In
a test build no store is installed, so the façade reports that the module is
not initialised rather than silently reading some other profile. A test that
needs preferences state calls the store-scoped twin of the function it
exercises (`*_from(store, …)`), and clones the handle into a worker thread when
it spawns one — the handle shares the cache, the revision and the locks, so
the worker reads the profile the parent wrote.

### The revision is per store

The revision advances **only** after a durable write has landed, so it
identifies a persisted value — never one a failed write manufactured. A
refused write (a corrupt file, an unreadable path) leaves the previously
published value and the previous revision authoritative.

Revisions are **per store**, so two stores can hold the same revision number
while carrying different preferences. A revision is therefore not comparable
across stores, and a derived cache needs the source identity alongside it.

### The lock order

The state lock is taken first and the write lock second, and both are held
across the mutator, the durable write and the publish. Holding the state lock
across the disk write is what serialises competing read-modify-write
operations: releasing it between the mutator and the write would let two
concurrent updaters both win the in-memory race against the on-disk one.

The reverse order is never taken. `restore_backup` and `reset` need the write
lock on its own, so they release it before publishing.

### A settings write is an update, never a load and a save

`update` and `try_update` are the only ways production code changes a stored
preference. The store has no whole-value write: a value loaded earlier and
saved later would put back every other setting as it was at the load, and a
provider key saved in between would be removed from the credential store as
well. `save` exists only in the test build, to seed a profile.

The mutator runs under the state lock, which is not re-entrant. Anything that
reads preferences itself (`preferences::load`, `provider_accounts`,
`validate_harness_default`, a launch resolver) must run before the update, with
its result moved into the mutator. `upsert_harness_default` shows the shape.

A startup repair that usually has nothing to change, such as
`merge_detected_profiles`, first applies its change to a loaded copy and only
opens an update when that copy moved, so an idle launch does not advance the
revision.

## The launch routing derives from one preferences read

`agent::launch_routing` memoises a routing under the key (the preference source
identity, the preferences revision, the spawn option, the provider and the
runtime). The value it stores and the key it stores it under must describe the
**same** preferences read: a caller holding one revision must not be served a
routing that was computed from another.

So the routing takes **one** snapshot and derives everything from it. The
stored pairing and its account
(`preferences::resolver::pairings::resolve_stored_pairing_and_account_from_snapshot`),
the preflight that refuses a custom endpoint without a primary model
(`preferences::preflight_resolve_provider_env`) and the spawn env
(`preferences::resolve_provider_env`) all read that snapshot. A write that
lands after the snapshot was taken therefore cannot publish a routing under a
revision that does not describe it — the write advances the revision, so the
next caller reads the newer snapshot and derives again.

This is why the env and the preflight take a **snapshot** rather than a store.
A store-scoped call reads preferences again, and that second read can answer
from a newer revision than the key names. The store-scoped twins
(`preferences::compatibility::resolve_provider_env_from`,
`preferences::compatibility::preflight_resolve_provider_env_from`) exist for
the sibling suites that own a store.

The rules are pinned by
`agent::launch_routing::routing_cache_tests::a_routing_reads_preferences_exactly_once`
and `::a_routing_is_derived_from_the_snapshot_it_is_keyed_on`.

## The Spawn Menu derivation reads one preferences snapshot and one alias table

Both production readers of the Spawn Menu — `available_providers` (the mobile
route `GET /api/providers`) and `list_providers_blocking` (the `list_providers`
Tauri command) — go through `agent::provider_menu::derived_menu`, which serves a
memoized `Vec<ProviderInfo>` instead of re-deriving.

Each row separates execution identity from brand identity: `harness_id` is the
possibly user-named or runtime-suffixed harness profile used for grouping and
launch resolution, while `brand_id` is the canonical backing harness adapter
for a native row or the account provider for a proxied row. Icon lookup uses
`brand_id` first and keeps profile-id parsing only as a compatibility fallback
for stored node provider ids and older callers.

Clients read the menu on a timer, not on demand: the Android client polls its
mesh/node/provider snapshot every 5s while foregrounded (`BuildmeshViewModel`), so
a paired phone idling on the node list used to re-derive the whole menu — the
per-runtime Codex probe included, and a failing probe is discarded rather than
served warm (`CodexInstallCache::discard_failed_entry`), which is why the
warm-native / cold-foreign split put 400-700ms in every pass — twelve times a
minute, each pass writing a log line. A cached read is what removes that rate; a
quieter log level alone would not, because the default filter already admits this
crate at `debug`.

### One preferences read per derivation

`preferences::resolver::snapshot::PreferencesSnapshot` is the single read. It
carries the values the derivation consumes — the effective accounts, the stored
pairings, the effective harness profiles, the harness order, the proxied child
order and the pairing-verification records — all from one read, plus the
**source identity** and the **revision** of the store that produced it, which
are what a caller memoises on. The stored collections
are views over the preferences value that read returned, so each one is stored
once: the snapshot and the preferences behind it read the same storage.

`agent::provider_menu::available_providers_with_preferences` takes that snapshot
and a detection snapshot as arguments and reads no preferences itself. Codex
install metadata comes from the non-blocking observation cache described below,
refreshed on a background thread when stale. The rows it produces are a pure
function of those arguments, so a **torn derivation is out of reach**: the read
happens in
`preferences::resolver::snapshot::load_snapshot` and nowhere else, and a write
landing mid-derivation does not reach a derivation that already holds its
snapshot. The snapshot loader is also the one place that decides what a failed
preferences read means — each resolver accessor (`provider_accounts`,
`harness_profiles`, `provider_pairings`) reads through it, so the
warn-and-fallback rule exists once rather than per accessor.

The rules above are pinned by the tests that came with the change:
`a_derivation_reads_preferences_exactly_once` and
`a_derivation_cannot_be_torn_by_a_concurrent_write` in
`src-tauri/src/agent/provider_menu_tests.rs`, and
`the_snapshot_reads_preferences_exactly_once` in
`src-tauri/src/preferences/resolver/snapshot_tests.rs`.

The harness order and the proxied child order have no standalone accessor: they
are read from the snapshot, because a caller that wants one of them wants the
profiles and pairings it ranks against too.

### One alias table

The `claude` → `anthropic` and retired `opencode` → `opencode2` mappings are
declared once, in `agent::harness_catalog::HARNESS_PROFILE_ALIASES`.
`harness_profile_alias` and `harness_profile_id_for_adapter` resolve them in
both directions, so no module re-derives them. `agent::harness_catalog::HARNESS_MENU_LAST` sits next to it: a
harness declares its own Spawn Menu position rather than the comparator
special-casing one id, which is why Terminal sorts last.

### The memo key is the source identity, the revision and the detection epoch

The memo is keyed on the triple (the preference source identity, the
preferences revision, the detection epoch).
The revision advances on each durable preference write, and a
change reaches the rest of the app only once one of those lands — so a
memoized menu is not older than the preferences cache the rest of the app
reads. Revision handling matches `agent::launch_routing`: it only moves
forward, so a derivation that sampled an older revision does not publish
over, or evict, a newer entry.

The source identity is the other half of the preference part of the key,
because a revision alone is not comparable across stores: two stores can sit
at the same revision number while holding different preferences, and neither
may serve the other's menu. The identity comes from the store that produced
the snapshot, so a memo is scoped to the profile it was derived from.

The third part of the key is `agent::detection::DetectionSnapshot::epoch`. The
detection observation is the derivation's other input — the installed set it
filters the harness profiles against — so it belongs in the key: a probe that
observes a different set bumps the epoch, and the memoized menu is derived again
straight away. A harness installed while the app runs therefore appears without
waiting for a timer. The 45s TTL remains as the backstop for the Codex install
probe — the same bound `codex::CODEX_INSTALL_CACHE_TTL` already accepts for
install metadata — but the epoch is the mechanism that reacts to a change.

The derivation's single log line is `debug`, not `info`: it carries the same
wall-clock and Codex-probe attribution fields it always has, for reading next to a
slow save-refresh, without ranking a per-poll line above the attention and
lifecycle lines it used to bury. Its test drives the derivation directly, because
the memo turns a second `available_providers()` call in one key into a hit.

### Settings reads use the Codex observation cache

The Spawn Menu derivation and the Settings pairing-status read use
`codex::cached_codex_install` (`agent::provider::adapters::codex::install_cache`)
rather than the blocking launch/verification cache. That observation cache serves
the last result immediately — a stale success or a negative probe — and refreshes
it on a single background thread when absent or stale. A cold first read returns
a pending error and spawns the probe; negative observations use a longer retry
window than the 45s success TTL so a missing WSL Codex install is not re-probed
on each Settings open or mobile poll. Completion clears the derived
menu memo (and the derivation refuses to publish a memo whose observation
generation moved while composing), then emits `provider-list-changed` through
the Tauri setup notifier so the open Settings context and spawn surfaces
recompute without waiting for a reopen.

`get_pairing_verifications` is async and runs on the blocking pool, so its
preferences read and status projection stay off the synchronous IPC path.
`compatible_providers_by_harness_from`, `effective_provider_pairings`,
`get_launch_targets` and `list_routing_options` each derive from one
`PreferencesSnapshot` read instead of re-reading the store per collection.

## Weekly CLI drift check

A harness can drop a flag Buildmesh passes between two Buildmesh releases.
`npm run check:harness-cli` installs the newest published CLIs into temporary
folders, runs only their version and help commands with an empty home folder and
no keys, and compares them with `.github/harness-cli-baseline.json`. It spends no
model tokens. The weekly `Build` run does this in **Weekly harness CLI drift**,
and a failure opens the same alert issue as a broken `main`.

It reports a new major version, a baseline flag that the help no longer names,
and a CLI it could not check. Ten harnesses are checked. The rest are listed under
`unchecked` with the reason, mostly that the vendor ships an installer and not an
npm package. `unlisted` holds flags an adapter passes that the help never named.

After a report, check the adapter against the new CLI, then record it:

```sh
npm run check:harness-cli -- --only codex --update
```
