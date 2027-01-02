# Mobile client

Status: current

## Provider usage on the phone

Tap **Usage** in the shared bottom destinations (Agents · Capture · Usage) on
either phone client to open read-only provider meters. Back or the system back
gesture returns to Agents. Quotas, reset times, balances,
explicit billing states and last-known timestamps come from the desktop's
existing usage command. Configure providers and credentials on the desktop.

`GET /api/usage?refresh=false|true` requires a paired Admin session and returns
`MobileProviderUsage[]`: an account display name and its `ProviderMeters`.
Disabled and removed accounts are excluded; account credentials are never
serialized. Automatic reads use the provider cache; **Refresh** requests a
fresh reading. Both clients refresh once per minute while foregrounded and
stop when the screen is left. Failed reads keep prior rows and show an error;
retry from the page. A last-known provider reading retains its own timestamp,
independent of the time the phone requested it. Older desktops need updating
to supply this route.

Both phone clients render the meters like the desktop Usage tab. Each meter's
reset is a clock chip beside its percentage in the right-hand value cluster,
showing the bare countdown (`3h 12m`, `<1m`) with the full countdown and local
reset time in its accessible name; it ticks each minute and disappears once the
reset passes or is unparsable, and an amount meter without a percentage places
the chip on its own row. Each bar carries the vertical period pace tick
("Period N% elapsed"), hidden when the label's period or reset is unknown.
A provider with [peak hours](providers.md) shows one row per group of models with
its current rate and the time to the next change, and its card takes the amber
wash while every group is at peak.
Amounts format 3-letter currencies as a prefix, a wallet hides a zero remaining
row, a balance with zero remaining and no monthly spend adds no rows, and
last-known readings use relative age. `UsageFormat.kt` mirrors the desktop
`src/lib/time.ts`, `src/lib/usagePace.ts` and `src/lib/peakHours.ts` helpers for the Android client.

## Node Glance on the phone

Both phone clients open a node with a **Right now** summary of what the agent
is doing, read from `GET /api/nodes/{id}/glance` every five seconds while that
screen is visible and never on the node-list poll. On Android it leads the node
screen, except for a node waiting on a person, whose request and reply stay
first. Elapsed times count from the desktop's `observed_at_ms`, so the phone's
clock is never compared with the desktop's. A desktop without the route answers
`404`, and the card says the desktop may need updating while the rest of the
screen works. See [Node Glance](node-glance.md).

## The Uplink on the phone

An agent whose harness has an [Uplink](uplink.md) opens in it on both clients.
**Terminal** and **Details** are in the bar above it, and Back from either returns
there. Other agents open on the node detail screen as before.
`src/mobile/screens/UplinkScreen.tsx` is a lazy chunk that shares
`useNodeUplink`, `useUplinkSend`, `useCommandMenu` and `src/lib/uplink.ts` with
the desktop. Its terminal panel is `TerminalScreen` with `embedded`.

## Create PR is node-scoped

A pull request the phone creates comes from an **agent node's worktree**, never from
the mesh root checkout. `POST /api/meshes/{id}/pr` therefore requires `node_id`, and the
route validates at the HTTP boundary that the node belongs to that mesh (403 otherwise)
before doing any work; `commands::pr::create_pr_for_node_source` re-checks the same
invariant because it is also reachable as a Tauri command. A mesh-scoped request can only
resolve `mesh.path`, which published the root's branch: `main -> main` for a root parked
on the base ref, and an unrelated feature branch otherwise — while the sheet displayed the
node's branch.

Both branches come from one resolver, `resolve_pr_source_for_node`:

- `head` is read from `env::node_working_path(&node)` (the Windows-side view — git never
  sees a WSL path), so it tracks the worktree rather than any cached DB field.
- `base` is derived from the mesh's own `base_ref` via `local_base_branch`, which strips a
  remote qualifier (`origin/trunk` → `trunk`) without mangling a branch whose own name
  contains a slash (`feature/x`). The client never has to assume `main`.

`GET /api/meshes/{id}/pr/source?node_id=` returns that same `PrSource` struct, so the pair
the sheet previews is by construction the pair the create path uses — they cannot drift
apart. The create request may carry `head_branch` as an assertion: if the worktree moved
between preview and submit, the backend rejects instead of publishing something the user
never saw. The open-PR recovery from #771 runs *after* source resolution
(`create_pull_request_idempotent` keys it on `head`), so the duplicate check consults the
node's real branch. Omitting `base_branch` lets the mesh decide it.

A node whose worktree branch equals the resolved base is rejected as "nothing to compare"
before GitHub is ever called.

### The description is optional, and GitHub answers `null`

Submitting the sheet with an empty description is allowed. GitHub's REST `/pulls` type
`body` as `string | null`, so a PR created without one comes back as `"body": null` — both
from the create acknowledgement and from the duplicate-recovery read that #771 performs. A
missing or null description must therefore read as an empty description everywhere:
`PullRequest`'s deserialiser accepts both, matching the summaries query, which already
degrades a null body to `""`. Anything else turns a PR GitHub *did* create into
`HTTP error: error decoding response body`, which reads the same as a genuinely failed
create: the sheet keeps its error state, and the retry that follows has no acknowledged URL
to show.

### PR-source failures are typed, not string-matched

`resolve_pr_source_for_node` returns `PrSourceError`, and each variant maps to exactly one
status: `NotFound` → 404, `NotOwned` → 403, `SameBranch` / `BranchUnknown` / `StaleHead` →
422, `Other` → 500. The routes read `err.status()`; **they never match on the message
text**. An earlier version chose 403 with `starts_with("Agent node")`, and three distinct
failures share that prefix — so an ordinary validation failure came back as 403. Because
`isAuthError` treats 403 as an expired session, the phone answered by clearing the token
and bouncing the user to the pairing screen (issue #2190 review).

This is why the status is part of the contract rather than an implementation detail:
**only a genuine authorization failure may reach `onAuthFailed`.** A 422 stays in the
sheet's error slot, where the user can pick another node. The same reasoning applies to
any new mobile route that resolves user-supplied identity — a 4xx that is not 401 must
not be able to log someone out.

## PR status and squash merge

Open a node's detail screen to see its open pull request, combined check
state, review decision and mergeability. The browser and native Android client
read the live worktree branch from the git branch route and match it to the
same-repository PR's `head_ref`; the node's stored base reference is not the
source branch. Fork PRs with a coincidentally matching branch are excluded.
The mesh's **Pull requests** shortcut switches between open and closed PRs
without merge controls for unrelated work. Closed PRs are read-only and offer
no spawn control. An incomplete feed states its returned count, reported total
when available, and reason; absence from a truncated feed does not establish
that a node has no PR.

The clients poll while foregrounded. The whole-list `/pulls` read behind the
poll is cached in the desktop backend for 20 seconds per (owner, repo,
state) with single-flight coalescing (issue #3134), so concurrent polls
share one upstream GraphQL walk and a failed walk serves the last good
feed instead of an error; within that window a poll can be up to 20
seconds behind GitHub. The browser offers **Refresh PR status**;
the Android client refreshes by pulling down and keeps its own **Retry** on a
failed read. Unknown
mergeability, drafts, conflicts, policy blocks, behind-base branches, failing
or pending checks, and required or changes-requested reviews disable merge.
Missing check/review fields are shown as not reported, rather than passing or
approved. Checks and reviews are nullable generated fields on
`GitHubPullRequest`, fetched with mergeability in the existing GraphQL summary
query, without per-row enrichment requests.

**Squash and merge** asks for confirmation with the PR number and branch
deletion. Confirm rechecks the mergeability route, then submits the PR URL to
the existing merge route (squash plus delete branch). GitHub remains the
authority for permissions and branch protection. An acknowledged merge removes
the PR and reports success. A failed request shows an error; refresh its status
before retrying, especially after an interrupted connection where the merge
may already have happened. Browser responses are versioned against refresh,
mutation and unmount; native polling is owned by the screen and foreground
lifecycle, and is cancelled while merging.

## Circuit Runs on the phone

A node that is inside a Circuit Run shows it. Both phone clients put one line on
the node card, for example `Needs you: Review Blueprint · Round 2 of 3 · Approval gate:
Needs approval`, and a **Circuit Run** panel on the node screen with the latest
reviewer verdict and report. The line turns amber only while the run is waiting for a
person. Wording comes from the desktop's own `circuitVocabulary` and `runNextSteps`
modules in the browser; Android uses the same human-readable state names.
Run needs also count in **Needs attention**, even when the agent itself is running.
Circuit changes and bulk attention dismissal invalidate the phone snapshot over
`/ws/events`; foreground polling remains the fallback.

`GET /api/circuit-runs` is the single read: one `NodeCircuitRun` per *implementation*
node (the run's source agent, or an agent a circuit step owns) whose run is queued,
running or paused, or whose failed run nobody has acknowledged. "Dismiss all" on the
desktop clears the same failed runs from the phone. A reviewer helper agent is part of
its source's run and is not listed on its own. The clients refresh it with the node
list (five seconds while foregrounded), so a run that reaches Needs approval shows
within one refresh. A desktop that predates the route answers `{"error":"not found"}`
with `200`; the clients read that as "no circuit support", and a failed circuit read
never takes the node list offline.

`NodeCircuitRun` is derived by `db::circuit::node_run` and generated to
`src/types/generated/`. Android's build generates its Circuit DTOs from those
exports with `scripts/generate-android-circuit-wire.mjs`; generated Kotlin stays
under the build directory. It carries the blueprint name, raw run state, the current step
with a plain role (`Review`, `Approval gate`), the review round and its limit, the
verdict and shortened report for the *current* pass only (a retry reuses the node id, so
an unmatched verdict belongs to an earlier pass), the history `revision`, and
`needs_you`. Each need has a kind:

| Kind | Meaning | What the phone offers |
|---|---|---|
| `approval` | An approval gate is parked (**Needs approval**) | **Approve…**, with a confirmation |
| `unverified` | Buildmesh cannot verify a step (**Unverified Checkpoint**) | Exactly the checkpoint actions the desktop run card lists for it |
| `input` | The agent raised a permission or question | **Open terminal to answer** opens the requesting agent, including a reviewer helper; the answer goes through the existing terminal path |
| `failed` | The run failed at this step | The run's `recovery` options: **Retry this step**, **I've done this — continue** |

Eligibility is not recomputed for the phone. `unverified` actions and `recovery` come
from `evidence::attention_inner` and `step_recovery::build_recovery`, the functions the
desktop run card reads, and the act routes call the desktop commands' implementation.
So Run Recovery is not offered, and is refused if sent, for a review approval, a
pull-request lookup or a spawn (`recover_is_refused_for_a_failed_review_approval`). A
review verdict recorded from the phone requires written evidence, as on the desktop,
and is attributed to the person.

| Route | Does |
|---|---|
| `GET /api/nodes/{id}/reviews` | List the built-in review plus valid manual Review Circuits in the node's Mesh |
| `POST /api/nodes/{id}/reviews` `StartNodeReviewRequest` | Start the selected review through the desktop's node-start command |
| `POST /api/circuit-runs/{id}/approve` `{node_id}` | Approve the parked gate (`approve_circuit_step`) |
| `POST /api/circuit-runs/{id}/outcome` `CheckpointRequest` | Recheck or record an Operator-recorded Outcome (`record_circuit_outcome`) |
| `POST /api/circuit-runs/{id}/recover` `RecoveryRequest` | Run Recovery (`recover_failed_circuit_run`) |
| `POST /api/circuit-runs/{id}/cancel` | Cancel and retire helper agents, as the desktop's Cancel does |

The run id is in the path; a body naming another run is `400`. A missing run is `404`.
A request the desktop refuses (a stale `expected_revision`, a step that already moved on,
a recovery that is not offered) is `409` with the desktop's own sentence. These routes
do not answer `401` or `403` themselves: the client reads those as a revoked device and
answers by dropping the session. Open confirmations are bound to the run and its
revision and close when either changes or the action is no longer offered.
Back, cancellation and backdrop dismissal are held while a decision is sending.

**Start review…** on the node screen offers the built-in Review Blueprint or a
saved Circuit with a manual root and a Review step in the same Mesh. The built-in
choice accepts one to ten rounds (default three). Its **Reviewer launch
configuration** picker offers the backend Spawn Menu's harnesses and saved
configurations, with Terminal excluded. The browser disables unavailable reviewers;
Android omits them and harnesses without turn-completion support. Default
inherits the desktop reviewer settings, then the source agent's provider. A chosen
configuration carries its model and effort into the review. The optional
`reviewer_provider` in `StartNodeReviewRequest` carries the Spawn Option or Launch
Configuration id through the shared desktop start command; older clients may omit
it. A saved Circuit keeps its graph's reviewer and round limit, so the override
controls are hidden and no override is sent. In the browser, a failed launch-menu
read offers Retry and leaves Default available; Android uses the dashboard's
provider snapshot. The source
must have a live process and a supported turn-completion hook or transcript
watcher. This is enforced by the shared desktop/phone start command. A repeated start returns the existing
live run rather than creating another one. A refusal stays in the sheet; resume
the agent on the desktop or correct the saved Circuit, then retry. Older desktops
without the choices route ask for an update. Unknown or failed Circuit reads do
not remove the successfully fetched node list.

Authoring or editing circuit graphs and Run History beyond the key events stay
on the desktop.

## Session-cookie recovery

The session is the HttpOnly `bm_session` cookie, so JavaScript cannot read it and the
cookie cannot repair itself: when a browser loses that cookie while its device is still
paired, its requests start failing authorization and the phone used to answer by clearing
the credential and demanding a fresh re-pair (issue #1577).

Recovery needs a credential the client can actually re-present, and that is the paired
device token in `localStorage` (`buildmesh_token`). `POST /api/session` accepts it as a
bearer credential and re-mints the cookie from the **same** token. That route only validates
an existing `device_sessions` row (`routes::session::login`) — minting an identity is
`pairing::exchange`, reached from `/api/pair` alone — so a recovery refresh adds no device
row and cannot duplicate a session.

The transport in `src/mobile/api.ts` owns the whole policy, through two entry points:
`apiFetch` (every data route) and `fetchMintTicket`. The ticket mint cannot route through
`apiFetch` — it must hand a 429's `Retry-After` back to `mintWsTicketWithBackoff` — so it
joins the same recovery seam explicitly rather than skipping it, since the terminal and
events sockets are what a reconnecting phone opens first.

- **One refresh per burst.** Screens fan out several requests at once, so a lost cookie
  arrives as a burst of 401s. They join a single in-flight `POST /api/session` promise; each
  caller then replays its own request exactly once. A replayed cookie that still 401s means
  the device itself was revoked, so the retry is capped at one and the 401 propagates.
- **Only 401 recovers.** A 403 means the device authenticated and was refused for a scope it
  does not hold; no refresh can grant it. See "only a genuine authorization failure may reach
  `onAuthFailed`" above.
- **A refresh that reaches no verdict is not a rejection.** The refresh has three outcomes —
  refreshed, rejected, and unavailable (the desktop app unreachable, rate-limited or erroring).
  Only *rejected* lets a screen call `onAuthFailed`. *Unavailable* surfaces as an ordinary
  non-auth error, so the screen takes its usual offline/error path and the stored token
  survives: a network blip must not cost a phone a pairing that is still valid. This is the
  distinction that keeps "clear credentials only when the refresh is rejected" true rather
  than aspirational.
- **The transport never clears the credential.** It re-raises the 401 and the screen's
  `onAuthFailed` remains the single owner of the clear-and-show-Connect transition, so the
  screen-stays-mounted guarantee and the re-pair path cannot drift apart. The token rides one
  `Authorization` header on the refresh call and never a URL.

Credential lifetime follows from that: a successful `restoreSession` **keeps** the token
(it is the same device credential the cookie carries, and retaining it is what makes the next
cookie loss recoverable), a **rejected** refresh clears it, a network failure keeps it
(nothing is yet known about its validity), and a fresh `POST /api/pair` clears it because
pairing mints a new device identity that reaches the client only as a cookie.

One limit follows from the pairing design and is deliberate rather than a gap to close here:
`/api/pair` returns an empty body, so a device paired since the cookie migration (#500,
#1756) has **no** token in `localStorage` and nothing to recover with — it still needs a
re-pair. Recovery serves the devices that hold a token. Changing that means handing the SPA
a second, cookie-scoped credential, which is a server contract change, not a client one.

## Sheet dismissal ownership

A sheet with an in-flight request owns its own dismissal. `Sheet` takes a `dismissible`
flag that gates the backdrop and Escape; the sheet gates its Cancel button; and it publishes
the flag through `onBusyChange` so the shell's popstate handler honours the same decision.
While a create is in flight the browser/OS Back gesture is *consumed and re-pushed*, so the
history stack keeps its depth and the sheet keeps the work it was protecting.

`Sheet` takes Escape through the [`useEscapeKey`](frontend-hooks.md#menus-positioning-and-escape)
stack, which `Modal` uses too. The layer that mounted last gets the key, wherever the focus
is, unless the focused control takes Escape for itself, as the open model list of
`LaunchModelPicker` does. A dialog opened from inside a sheet therefore closes alone and the
sheet stays open. A sheet that is not `dismissible` keeps its place in the stack and does
nothing, so Escape does not reach a layer below it either.

Completion is scoped to the sheet instance that started it: `prSheet` carries an
`instanceId`, and `onCreated` ignores a completion whose id no longer matches the open
sheet. Without that, a sheet dismissed mid-request (or retired by auth recovery) would
complete into nothing and pop the *screen's* history entry, navigating the user backwards
silently. Submitted fields are frozen while the request is in flight, so the values on
screen always match the ones GitHub received. `Sheet` also carries `role="dialog"`,
`aria-modal`, and focus containment.

On opening, `Sheet` focuses its first field, else the first enabled button of its
`.sheet-actions` row, which is Cancel, else its first control. Cancel comes before the
launch rows so that an Enter key still held down does not start an agent. Cancel takes the
focus without scrolling, so the page does not move while the sheet slides in.

`Sheet` puts its children in one scrolling `.sheet-body` and its `actions` in the
`.sheet-actions` row below that body, so the row never covers a focused control or a text
area. A sheet without `actions` has the body alone.

### A sheet names itself

`Sheet` takes a `label` and renders it as the dialog's accessible name. A sheet that
says what it is for — "Actions for buildmesh" — tells a screen-reader user which
thing the actions belong to; a sheet without one announces a bare dialog, and the
mesh it acts on becomes unknowable (issue #2776). The name carries the **identity of
the subject** (the mesh, the pull request), not the surface: the visible heading may
repeat it, but the accessible name has to identify the subject on its own.

Naming is the `label` prop rather than `aria-labelledby` on the visible heading. A
heading label would announce the subject alone ("buildmesh") and drop the action
context; `label` lets the name say both.

### Toasts sit under sheets and above the navigation

The browser client layers its overlays as toast (300), `Sheet` (350), offline overlay
(400). Every sheet uses the one `.sheet-wrap` level, so a toast that is still open can
never cover a sheet's buttons, whichever screen opened it.

Several toasts can be open at once, so none positions itself. `App` renders one
`.toast-stack`, which holds the position and the layer and lays the open toasts out in a
column. A toast that belongs to a screen renders into it through a portal: `App` passes
the element down as `toastStack`, and the toast goes away with its screen. A toast wraps
long paths and URLs rather than growing wider than the screen. When the toasts are taller
than the space above the navigation, the stack scrolls. Its scrollbar is hidden because a
toast slides in from below, which would flash a bar beside it.

The stack's box ends 4px outside the toasts, just enough for their focus rings, and is not
rendered while it is empty, so a tap anywhere else reaches the screen underneath. Keep
`pointer-events: none` off the stack: on iOS a swipe on a child that takes taps does not
scroll such a container ([WebKit bug 183870](https://bugs.webkit.org/show_bug.cgi?id=183870)).

The lowest toast sits 16px above `MobileNav`. The bar's height follows the text size and
the phone's safe area, so `MobileNav` measures itself and publishes `--mobile-nav-height`
while it is mounted. On a screen without the bar the variable is absent and the stack
falls back to the bottom safe area.

## Launch and resume visit ownership

Creating an Agent Node from an Issue or resuming an archived session spawns a real
agent, so the completion arrives long after the tap. Navigation on completion belongs
to the **user's current visit**, not to the component that happened to start the
request (issue #2327).

A component's unmount is not that decision. The backend half of the work is
acknowledged the moment the user commits it — the worktree exists, the process is
starting, the session is imported — and must be allowed to finish. Only the
*presentation* half, the navigation to the result, is retired when the user leaves.
Retiring a visit never cancels the request: `spawnFromIssue` and `importAndResume`
carry no `AbortSignal`, and a completed operation becomes discoverable through
`NodeList`'s own refresh instead of yanking the user off whatever they opened next.

`src/mobile/launchVisit.ts` owns the mechanism, and it is deliberately small: an
App mints a fresh `visitId` for every visit to `issues` / `sessions`, the screen
captures that identity **before** its `await`, and App's single `completeLaunch`
transition asks `launchVisitIsCurrent` whether that identity is still what it has on
screen. Returning to the same Mesh's Archive mints a new visit, so the request the
user walked away from can never claim the screen they came back to. `meshId` is part
of the identity for the same reason.

Both screens pass the identity with the node (`onSpawned(node, visit)` /
`onResumed(node, visit)`), and each drops its own late writes — error text, busy
slot — once its read effect's signal aborts. `visitId` is a dependency of that
effect, alongside `mesh.id`, so a new visit is a new screen load: it reloads the
feed, releases the previous visit's busy slot, and — on the Issue launch sheet —
releases `pending`, which otherwise leaves the sheet both undismissable and
unlaunchable.

Two independent checks hold this up, and both are needed. The screens decide what
they may still report, and App — which owns navigation — decides what it will still
navigate to, so a screen that mis-retires its work still cannot move the user.
`completeLaunch` carries the existing auth-recovery guard as well, which covers the
one tick where a completion and a 401 arrive together: the credential is already
cleared and Connect is already scheduled, but React has not re-rendered, so the ref
mirroring the displayed screen would otherwise still say "Issues" and let the
completion navigate over the pairing screen.

Auth recovery is otherwise unaffected and stays centralized: a genuine 401 from the
visit on display still runs the clear-and-Connect policy, while a 401 belonging to a
screen the user left is inert, exactly like its error text.

## Mobile Changes review triage

Both phone Changes views order and group the Node Change Set by review weight
from the shared backend classification: source, tests, then collapsed
generated, lockfile and snapshot groups with their reason shown. The summary
card sizes files and lines needing reading against mechanical changes, and
hides line totals while the changed-file window is truncated. A large reading
review shows the split warning and a one-click **Ask agent to split** button
that sends the prompt through `POST /api/nodes/{id}/input` (`sendKeys` on
Android). The status route keeps its array body; the mobile web parses the
`X-Buildmesh-Review-*` headers in `parseReviewHeaders`, and Android uses
`BuildmeshApi.getWithHeaders` and `ChangeReview.kt`. Older desktops without
the headers still render the ordered rows with a summary derived from the
groups received.

## Mobile diff empty states

The diff route diffs a file against the node's **merge base** with its mesh `base_ref`
(ADR 0005), never against HEAD, and the copy says so. A hunk-less diff is not
automatically "no changes": the mobile client consumes the generated `FileDiff` type, so
`binary`, `status`, `old_path` and the `additions`/`deletions` counters are visible to the
screen. It distinguishes a binary file (new, changed or deleted), a rename with unchanged
contents, a metadata-only change, and a genuinely unchanged file. A symlink's content in the
diff is its target path as one line: the engine reads the link itself, never the file behind
it (`NewSide` in `src-tauri/src/diff/engine.rs`). Outside a merge conflict, a submodule's
content is the `Subproject commit` line from libgit2's patch, which the changed-file lists
count too (`diff_plan` in `src-tauri/src/git/diff.rs`). Hand-declaring these interfaces
dropped exactly those fields and collapsed all four cases into "No diff (file matches
HEAD)" — a false claim about files that demonstrably changed.

## Mobile task navigation and idea capture

Both phone clients follow one navigation model (issue #3171): the bottom
destinations **Agents · Capture · Usage**, plus **Relay** on Android, with Capture carrying the bar's
only accent fill, and Settings as a step from the home app bar's gear action
(Back returns to Agents). Detail screens (node, terminal, changes, diff,
issues, pull requests, archive, settings, jump) show Back and hide the bar.
The browser renders the bar from the shared `MobileNav` component on the
Agents/Capture shell and Usage; Android renders `NavigationBar` on a phone
and a rail on a wide window. There is no floating action button on either
client.

The home screen has one list, **Agents**: a summary strip whose three counts
(Need you, Running, All) filter the list in place, then the search field, then
the attention sections (problems, Circuit Runs that need you, waiting for
input), then each mesh under a heading with its colour swatch. A mesh heading
carries one tonal **New agent** split button and a More button; a blank node,
pull requests, issues, the archive (and Android's Channel chat) are in the More
sheet. List empty states use the shared titled `CenterNote` copy recorded in
[DESIGN.md](../../DESIGN.md#mobile-patterns). An agent with an
[Uplink](uplink.md) opens in it. Node detail names the agent once
in the app bar with its status beneath, leads with a waiting request or the
**Right now** glance, then controls, a full-width primary **Open terminal**,
secondary actions on the next row, and a reply composer pinned under the
scrolling page. See [DESIGN.md](../../DESIGN.md#mobile-patterns) for the
component vocabulary and client-specific states. NodeList owns the browser
list's polling and attention events; NodeOverview polls the selected node and
sends short replies through the acknowledged HTTP input route.
CaptureIdea retains a browser-local draft until creation succeeds. Its Agent
choice lists **Mesh default** first, and a mesh card's split button opens
Capture with that mesh and the chosen launch already selected. A create
request without a provider or saved configuration launches the mesh default, the
same chain the desktop sidebar uses. Its prompt
crosses the generated CreateNodeRequest boundary into SpawnIntent::Prompt,
so the existing spawn orchestrator owns initial prompt delivery. The create
route validates text size. Whether the harness can take an initial prompt is
the rule in services::agent_node, shared with the desktop commands.
Mobile never races terminal startup by injecting the idea as keystrokes.

## Mobile node controls and tap-to-answer

Both phone clients put the desktop's node actions on the agent detail screen
(issue #3170), so stopping an agent has a visible control alongside the
Android swipe:

- **Rename** opens an inline name field. The browser shows the new name while the
  request is out, and a refusal restores the old one and reopens the field as
  typed. Saving sends
  `POST /api/nodes/{id}/rename` with the generated `RenameNodeRequest` body.
  The backend validates through `services::agent_node::validate_rename_name`,
  the desktop command's own helper, so an empty or over-long name answers
  `400` with the desktop's sentence — `name cannot be empty` or `name too long
  (max 80 chars)`, pinned by
  `rename_validates_with_the_desktop_sentences_and_returns_the_updated_node` —
  and a rename emits the same `node-renamed` event as the desktop.
- **Restart agent** / **Resume agent** uses one route,
  `POST /api/nodes/{id}/restart`, which behaves like the desktop's
  `spawn_agent`: a node with a stored `cli_session_id` is resumed
  (`SpawnIntent::Resume`), otherwise it is started fresh. The route resolves
  the harness through `resolve_resumable_harness` and answers `409` with the
  sentence `resolve_resumable_harness` returns when the harness is unknown or
  lacks resume support (pinned by
  `restart_refuses_non_resumable_harnesses_with_the_desktop_sentence`); a spawn
  pipeline error is also `409` with its sentence. A started agent
  answers `200` with the updated node; a skipped spawn answers `202` with the
  node. Both clients show Restart for a node in `error`, Resume for a
  `suspended` node with a non-empty `cli_session_id`, and for an `idle` node
  Resume when it has that id and Restart when it does not. Every one of them
  needs a provider row that declares `capabilities.supports_resume`.
  The lookup (`providerForNode` in `src/mobile/nodeControls.ts` and
  `NodeControls.kt`) fails closed until the provider list has the row, while
  the backend remains the authority for any direct request.
- **Close** is visible on the detail screen with the existing Work-list
  confirmation copy ("Stop this agent and remove it from Work? Its worktree and
  files will be kept."). The backend's refusal text is shown inline (web) or in
  the confirmation dialog (Android) and the node stays put; the row leaves Work
  only after `POST /api/nodes/{id}/close` acknowledges it. The swipe remains
  an Android shortcut to the same confirmation.

The reply composer accepts text for `ready`, `awaiting_input` and `idle` nodes,
except an `idle` node whose process has ended. `POST /api/nodes/{id}/input`
would answer `503` there. The disabled composer then names the control the
screen offers, or the desktop when it offers none. The rule is
`processHasEnded` and `acceptsReply` in `src/mobile/nodeControls.ts` and
`NodeControls.kt`. An `idle` node has ended when one of these holds:

- Its row says `process_running: false`. `GET /api/nodes` and the rename and
  restart answers fill this field from `PROCESS_REGISTRY.is_alive`. Every other
  read, and an older desktop, leaves it out, which means unknown. It is not the
  lifecycle kind of the same name.
- Its `lifecycle` snapshot has status `idle` and kind `session_exited` (a clean
  exit) or `process_idle` (a kill). In the browser a live event patches this
  snapshot into the row, whose `process_running` keeps its older value until the
  next read. An older desktop sends only the snapshot.

The snapshot alone does not cover an agent that ended while a question, a
permission request or background work was its last harness report.
`commit_agent_lifecycle_inner` then keeps that older snapshot, and the node row
omits it because its status and timestamp no longer match. The row looks like
that of a running agent that a Circuit step set to `idle`; only
`process_running` tells them apart. The running agent keeps its composer open.
Resume or Restart changes nothing for it: the route answers `200` with the same
node.

`process_running: false` does not close the composer for any other status. A
reply to a `ready` or `awaiting_input` node without a process answers `503`; the
phone shows the error and keeps the text.

Each enumerated answer to a question is a tap that prefills the reply composer
— on the node detail screen and on the mesh's attention deck (the deck hands
the choice to the detail screen's draft). The tap sends no keystroke:
`POST /api/nodes/{id}/input` is still posted only by Send. A non-permission
attention card's chip therefore reads **Open to answer** / **Open to respond**
and opens the node detail composer instead of the terminal. Permission
Allow/Deny chips keep their own path and send the desktop's `y\r` / `n\r`.

## One control vocabulary per phone client

Both phone clients follow one small set of rules, so the same shape means the same thing
on either screen. The browser's rules live in `src/mobile/styles.css`, the native
client's in `Theme.kt`, and each is a reading of
[DESIGN.md](../../DESIGN.md#mobile-patterns):

| Meaning | Browser | Android |
|---|---|---|
| The region's one filled action | `.btn-primary`, resting at `--accent-rest` | `buildmeshButtonColors()` |
| A secondary action | `.btn-ghost` — neutral label, hairline | `buildmeshSecondaryButtonColors()` |
| A list card's compact spawn control | `.spawn-split-compact` — tonal | `buildmeshTonalButtonColors()` |
| A form picker | grouped `<select>` or sheet | `buildmeshSelectorColors()` with `buildmeshSelectorBorder` |
| A text field | `.field` | `buildmeshTextFieldColors()` |

Bar and overlay chrome rest at the same fill without being `.btn-primary`: the browser's
Capture pill (`.mobile-nav-plus`) and the terminal's jump-to-latest button both paint
`--accent-rest`, because each is the one action of the region it sits in.

The shared constructors settle several rules that are easy to get wrong:

- **A picker is not a secondary button.** Android's `Selector` (mesh, review rounds) and
  `LaunchPicker` (launch configuration) both open a list of choices and show the one in
  force. Giving one of them the outlined-secondary recipe would have made the two look
  like different kinds of control on the same form, and its neutral label reads as
  disabled. Both take the text field's surface and hairline with a primary label instead.
  They keep different label layouts on purpose: `LaunchPicker` stacks a small field name
  above the choice because a launch label can be long, while `Selector` stays one line
  (`Mesh: buildmesh`) so a selector reads as a row in a form. `LaunchPicker` sets
  `contentDescription` from its label and choice; `Selector`'s accessible name is its
  visible text.
- **A verdict chip keeps its verdict colour.** The approve and deny chips in
  `ReplyControls.kt` pass their own `contentColor` on purpose, so the neutral secondary
  recipe does not apply to a control whose colour *is* the information.
- **A filled control restyles when disabled, rather than fading.** `buildmeshButtonColors()`
  swaps the accent fill for `cardHover` and the label for `muted`. The desktop rule it
  mirrors is in [DESIGN.md](../../DESIGN.md#action-fills): fading the fill and the label
  together takes the label below the contrast floor, and a phone reads a translucent
  accent as a pressed or broken control.
- **A connected terminal shows no status text.** A "Connected" label above live output
  competes with the agent's own text, and **Reconnect** offered during a first attempt
  reads as a fault the user is expected to fix, so the status is drawn only while the pane
  is connecting or disconnected, with the wait centred in the space the terminal will
  take. The notice about a missing process describes the agent, not the connection, and
  also shows while connected. **Latest** keeps its place whenever the viewport is panned back into the
  scrollback, connected or not: that control is how a phone returns to the live tail, and
  it is the one thing this row exists for. The pane publishes its connection state as
  `stateDescription` on the focusable terminal surface while live and on the visible
  status text while connecting or disconnected, rather than on the text-less
  container; `TerminalRenderingTest` waits on the same semantic contract. The status
  and renderer-ready state are keyed by node; the same test's
  `switchingNodesDropsThePreviousConnectionStatus` covers that boundary. If the
  renderer still has not reported ready after eight seconds, the pane offers
  **Reconnect**; that action reloads the renderer before any socket has started. The
  status text is the socket's own, so an
  automatic retry reads "Reconnecting…" rather than starting over at "Connecting…", and a
  failure stays latched: **Reconnect** remains offered through the attempts that follow it
  instead of disappearing as soon as one is made. The latch decides the button, not the
  colour — an attempt the user started reads as an ordinary connection attempt until it
  fails again. A dropped connection unmounts the terminal view and this panel takes its
  place; a reconnect asks for the node's terminal again, and the desktop replays the
  snapshot it retained for that channel. The re-mount of the client's own `WebView` is
  not covered by an instrumentation test.
  The row keeps a fixed minimum height whether or not it holds a control. Hiding the row
  when the terminal is live would resize the `AndroidView`; the page re-fits to the taller
  viewport and ends up showing output above the newest line, so **Latest** reappears the
  moment it is used. `TerminalRenderingTest`'s
  `realTerminalRendersSnapshotAndBinaryOutputWithUsableGeometryAndInput` is the test that
  failed when the row was removed instead of reserved.

A meter card answers its label in one merged row with a value column: `UsageRow` and
`UsageValue` put amount and percent readings right-aligned in tabular figures, so a
scan down the card lines up, and an "Unlimited" plan states its own label rather than
floating a bare word in the meter's place.

The picker rule applies to the native client; the browser keeps its own `.btn-primary`
and `.btn-ghost` from the same recipe. DESIGN.md gives the browser's disabled look of
[`.btn-ghost`, `.spawn-menu-item` and `.icon-btn`](../../DESIGN.md#buttons) and of
[`.field`](../../DESIGN.md#inputs). The reason in an unavailable launch row stays
`--text-dim`. A disabled `.field` sets `opacity: 1`, because browsers fade some disabled
fields themselves: Chromium a `select`, iOS Safari an input or textarea.
`tests/e2e/mobile-disabled-pressed-states-verify-smoke.spec.ts` reads the painted
disabled state of `.btn-ghost`, `.spawn-menu-item`, `.icon-btn` and `.field` in both
themes.
`tests/unit/mobile-tokens-contrast.test.ts` recomputes the browser's contrast ratios
from the stylesheet, and `tests/unit/android-token-mirror.test.ts` checks the native
constants — including that `MeshColors.accentRest` is the accent at the alpha
`--accent-rest` declares — so the resting fill is measured across both clients rather
than only inside each one.

## Phone events connection lifecycle

`useWsEvents` owns one connection for its mounted screen, including the ticket
mint before a WebSocket exists. Its explicit states are `idle`, `minting`,
`socket`, `backoff`, `rate-limited`, `unauthorized`, and `disposed`.

Foreground and network-return events cannot start another mint while one is
pending, or replace a socket that is connecting, open, or closing. A socket
failure retires its handlers and closes it before the next attempt. Error and
close callbacks from the same attempt consume one backoff slot; the ladder is
1/2/4/8 seconds, capped, and a successful open resets it. Foreground/network
return may bypass a pending delay.

Each mint has a 15-second deadline covering ticket acquisition and any wait for
shared cookie recovery. Expiry cancels its ticket fetch and takes the ordinary
backoff path; late success or failure from that attempt has no authority over
the replacement. The transport accepts an optional abort signal, checks it
before retrying a rate-limited mint or replaying after cookie recovery, and
leaves shared cookie recovery running for other callers.

A mint rejected for authentication calls the screen's recovery handler once
and ends that connection. A 429 pauses after the transport's bounded retry;
foreground/network return can try again, while the list poll remains the
fallback. Unmount retires the whole lifecycle before releasing its socket or
timer. Late ticket success/failure and queued socket callbacks cannot publish,
report auth failure, or re-arm a timer for a departed screen.

`tests/unit/mobile-events-reconnect.test.tsx` covers this contract through the
hook with controlled ticket promises, fake sockets, and fake time. The terminal
screen has a separate bounded reconnect/countdown policy. See the
[state-machine inventory](state-machines.md) for both owners.

## Phone polling lifecycle

`useVisibilityPolling` (`src/mobile/useVisibilityPolling.ts`) is the single owner of
the phone's foreground refresh cadence: NodeList, NodeOverview, PullRequests and
CircuitRun all hand it a `refresh` and an interval instead of arming their own timers.
Its contract has three parts, and each is owned by a specific mechanism rather than by
caller discipline.

**One chain per instance, disposed on unmount.** The timer, the sequence token and the
`AbortController` live in the effect's closure, so a mounted screen owns exactly one
chain and no instance can re-arm or abort another's. Cleanup marks the instance
disposed *first*, then cancels the pending tick, then aborts the in-flight request; a
tick that settles afterwards re-arms nothing, invokes nothing, and reports nothing to
`onError`. `refresh` receives that `AbortSignal` as its second argument and passes it
to `fetch`, so leaving a screen cancels the request it actually issued instead of
holding a connection open for a response nobody will read. A cancelled request says
nothing about the desktop, so NodeList's `isLatest()` check drops it before `onOffline`
can report an unreachable one.

**Which result may commit.** `refresh` also receives `isLatest()`. A refresh that
started earlier, or any refresh after disposal, must check it before touching state —
that is what drops the hung-fetch-during-mobile-suspend response minutes after a fresh
one landed. Consumers also keep their own mounted/revision check; `isLatest()` is about
polling order, not about being mounted.

**A failed read is not an empty one (issue #2330).** The desktop answers `503` when it
could not read authoritative state (see
[remote access](remote-access.md#lanvpn-exposure--self-signed-tls)). That response must
leave the visible snapshot untouched and retry on the next tick — it says nothing about
how many nodes exist, so reconciling against it would blank a populated Work list. Only
a `200` may replace the snapshot. Concretely: `NodeList`'s `catch` routes `401`/`403`
to `onAuthFailed`, a `5xx` to the **stale notice** (the desktop answered — it just could
not read its own state — so the full-screen "can't reach the desktop" overlay would be a
false claim *and* would cover the data we kept), and anything else to the same notice
worded for an unreachable desktop. `onOffline` and its full-screen overlay are only for a
phone with no list to show; none of them clears `nodes`. The next successful poll calls `onReachable`, which retires an
offline overlay raised while reads were failing, and drops the stale notice. Convergence
is part of the contract — an overlay that outlives the fault hides data that is already
fresh.

**Reads commit in start order, and events do not starve them.** `useNodeListSnapshot`
drops a read only when one that *started* later has already settled. A stream of events on
a slow link therefore still commits the reads it overtakes; lifecycle patches that arrived
after a read began are replayed over its rows. Event-driven reads run one at a time with
one trailing read for whatever arrived meanwhile.

**Screens repaint from the last read.** `src/mobile/screenCache.ts` holds the last
successful read behind the agent list, Issues, Pull requests, Usage, Archive and Changes,
plus the list's search, filter and scroll. A screen paints it at once and always starts a
new read. The cache is memory only and `disconnectWithNotice` clears it, so nothing read
from a desktop outlives the pairing. Cached rows are a claim about the past: Approve and
Reject stay disabled until this visit's first list read, and Squash and merge until its
first pull request read, and again after a failed one. Open and closed pull requests are
separate entries, so one filter's rows never appear under the other. Renaming and closing
an agent update the cached list on acknowledgement.

**Code loads ahead of the tap.** Once the desktop has answered, `src/lib/preload.ts`
loads the chunks one tap away while the page is idle, one at a time, and not at all when
the browser asks to save data. The terminal chunk waits until an agent is open.

**When the chain runs.** Each tick is a chained `setTimeout` armed only after the
previous refresh settled, so iterations are `intervalMs` apart rather than overlapping.
`visibilitychange` and `online` fire exactly one immediate refresh each and then
re-arm; `hidden` and `offline` cancel the pending tick. Network return can precede
foreground, so the `online` handler re-arms but defers its request while the document is
hidden — the single refresh happens on whichever of the two conditions clears last. The
*first* tick is deliberately not gated on `navigator.onLine`: it is the probe that
tells the screen whether the desktop is reachable, and `onLine === false` is a hint
rather than proof. Polling never pauses a live request on the strength of a browser
hint alone.

## Pull to refresh

`usePullToRefresh` writes the pull distance into `--pull-y` on the browser's list region
(`.pull-region`) once per animation frame, never into React state. The list and the
indicator above it both move by that distance with `transform`, so the indicator fills
the space the list has just left and no frame costs a render or a layout. `--pull-y`
is registered as non-inheriting, and those two elements read it from the region
explicitly; otherwise each frame would also recalculate the style of every row.

## Phone issue triage

Both phone clients filter open issues by title, number or label. Cards show
labels, author and blockers found in the loaded open feed; tapping a card
expands a bounded body preview and its GitHub link. Blockers outside the loaded
feed cannot be resolved. Feed completeness stays visible even when a filter
matches nothing, so a partial read does not imply that the repository is empty.
When the feed's `remote_state` is `missing` or `non_github`, the browser client's
issue and pull request lists say "No GitHub remote". A desktop too old to send
`remote_state` leaves the phone with its earlier text.

**Edit tags** lists repository labels and changes one label per acknowledged
request, preserving collaborators' other labels. Enabled issue-triggered
Autopilot circuits identify their watched tags in the editor. Adding one makes
the issue eligible on the next poll; dependencies and existing runs still apply.
GitHub failures retain the previous selection and allow retry. Repository label
load failures have a separate retry; older desktops without these routes need
an update to use the editor.

The admin-only `GET /api/meshes/{id}/issue-labels` returns the generated
`IssueLabelCatalog` (names and mesh-scoped enabled circuit trigger names).
`POST /api/meshes/{id}/issues/{number}/label` accepts `{label, present}` and awaits
the desktop's single-label command. GitHub write failures are HTTP 500, distinct
from HTTP 401/403 device authorization failures.

`POST /api/meshes/{id}/issues/{n}/spawn` runs the desktop Issues probe's
`create_issue_node` and answers with the committed node as soon as its row
exists. The body is `{title, provider?, configuration_id?}`. Omitting both launch
fields means the mesh default, and unknown fields, such as the retired issue
`body`, are rejected with 400. `POST /api/meshes/{id}/pulls/{n}/spawn` is the PR
probe's `create_pr_node`, taking `{title, head_ref, head_sha?, head_repo_owner?,
head_repo_clone_url?, provider?, configuration_id?, confirm_shared_branch?}`. Both routes build the
prompt on the desktop from the user's template, so the phone never sends one.
When the PR head branch already has a non-archived PR-attached node in the same
repository, an unconfirmed spawn answers 409 with the stable
`shared-active-branch:` prefix. The web and Android clients show a separate
branch-sharing confirmation and retry once with `confirm_shared_branch: true`;
declining leaves no node behind.

On the web client, the launch is the desktop's **split button** (issue #2385),
the same shape the Android client and the desktop sidebar use (see
[Screens and ownership](android.md#screens-and-ownership)). The main half
starts the mesh default and the chevron opens the Spawn Menu, so the phone
does not ask for a second confirmation: the split button *is* the
confirmation. The menu lists the backend's own rows in the backend's own
order, saved Launch Configurations included, minus the rows that cannot take a
first prompt. A saved configuration row launches its own `spawn_option_id` with
the configuration's id beside it; the mesh default sends neither field.
Browser back dismisses an open Spawn Menu sheet and is consumed while that
sheet is open. While a launch is in flight the sheet owns the request: it
cannot be dismissed and its rows are locked, so a second tap cannot start a
second agent. A launch that fails is reported *inside* the sheet, because the
sheet stays open so the user can pick again and the screen's own error line
would sit behind the sheet's backdrop.

## The phone's Spawn Menu

`GET /api/providers` carries the backend's ordered Spawn Menu. Its native
harness rows also carry selection-only `logins` metadata (id, label, default
and signed-in state); login homes and OAuth details are excluded. The response
remains an array so older phone clients can ignore the additive field.

`src/mobile/spawnMenu.ts` projects that catalogue for the launch context.
Sheets show scrollable harness/login sections with full-width touch targets;
Capture and built-in review forms use grouped native HTML selects. The shared
`launchSelection::offeredUnderLogin` rule also serves desktop menus: unpinned
configurations follow the selected login, pinned ones appear under their owner,
and provider routes appear under Default. Unsigned additional logins remain
visible with a disabled row and desktop sign-in guidance. A single login keeps
the existing configuration-pin/default behavior.

| Choice | Request fields |
|---|---|
| Mesh default | No provider, configuration or login; backend resolves its default chain |
| Spawn Option | `provider`, plus `login_id` when explicitly selected |
| Saved Launch Configuration | Its `spawn_option_id` as `provider`, `configuration_id`, and selected `login_id` |

The create, issue and PR adapters forward these fields through the desktop
selection resolver. Create-operation retry identity includes an explicit login,
while requests without a login retain their existing retry identity. Capture's
stored and mesh-card preset choice includes login identity; unavailable stored
choices require another explicit selection. Built-in review sends the selected
configuration/provider as `reviewer_provider` and the login as
`reviewer_login_id`; saved Circuits keep their configured reviewer. Archived
resume keeps its provenance-based executor and does not offer replacement logins.

The menu reaches the phone through three surfaces, each a split button
(`src/mobile/components/SpawnSplitButton.tsx`):

- an **issue** card — the main half starts the agent with the mesh default,
  the chevron picks a launch;
- an **open pull request** card — the same pair, on the mesh's pull request
  list. A node's own pull request list has no split button: it is a read-only
  view of the branch that node already works on;
- a **mesh** card — both halves open Capture with that mesh and the chosen
  launch already selected, because Capture is where the first prompt is
  written.

The main half carries the **default provider's brand mark** beside its label,
the same mark the desktop's quick-spawn half shows (issue #2040): the mark is
how the user tells *which* provider the default half will run before they tap
it. The mark comes from the mesh's **pinned** default Spawn Option only. An
app-wide default is invisible to the phone, so an unpinned mesh keeps the
**Mesh default** label with no mark rather than a wrong one, and a saved
Launch Configuration is a recipe rather than a Spawn Option, so its row is not
the mesh's default either.

Capture offers **Mesh default** as its own choice, and a create request for
it carries neither `provider` nor `configuration_id`.

Capture's mesh-card preset is the surface's choice, not the user's: it never
overwrites the stored destination, so the user's own mesh and agent survive a
visit to Capture. Only an explicit change to either field is stored.

The menu read is secondary: it never reports an authorization failure on its
own, so a menu read can never sign the user out of a screen they have not
acted on. The surface's own read — the issue feed, the pull request feed —
owns the session-expiry signal.

## The phone's terminal scrolls by touch

xterm's own scroller answers the mouse wheel only, so a phone reaches older
output only through a touch bridge — the shared one described in
[Terminals](terminals.md#mobile-terminals-scroll-by-touch-through-one-shared-bridge).
This client wires it in `src/mobile/screens/TerminalScreen.tsx`; the native
Android client wires the same module into its WebView bundle. A vertical drag
on the terminal surface moves the xterm scrollback, and the app bar keeps its
own swipe-to-dismiss gesture on the surface above it.

This matters more on a phone than it looks. The soft keyboard shrinks the
terminal to a fraction of the screen, so the amount a user can read at once
drops sharply — scrolling is what keeps the history reachable. The client
also tracks whether the viewport still sits on the live tail and offers
**Jump to latest output** when it does not, because a panned-back terminal
would otherwise have no way back to the running output.

## The phone types into the agent, not into a separate line box

The browser terminal does not use xterm as its input owner. Its xterm is created
with `disableStdin` and the screen does not forward `term.onData`, so parser
replies stay inside the renderer: replaying historical `ESC[c` or `ESC[6n`
bytes are not written back as a phone answer. A visually hidden
textarea owns keyboard input instead. The **Type** quick key and a short tap on
the terminal focus it inside the touch gesture. xterm's own read-only textarea
is marked `inputmode="none"`, and any focus it receives through compatibility
mouse handlers is redirected back to the input owner.

`src/mobile/terminalInput.ts` owns the byte encoding. Special keys follow
xterm's current application-cursor mode and modifier encoding, while text uses
`beforeinput`/`input` rather than key names so soft keyboards, autocorrect and
IMEs can produce the text. Composition is streamed as a difference from the
held-back text, with deletion counted in Unicode code points. That keeps slash
menus, `@` completion and Tab completion live in the agent's own input instead
of batching a whole line in Buildmesh first. Accepted input writes also record
terminal-writer input activity, so a small echo still takes the interactive
output fast path.

The terminal socket opens for any existing node, with or without a process, and
the server only logs input that no process can take. The phone clients
therefore refuse the input themselves (`terminalHasNoProcess` in
`src/mobile/nodeControls.ts` and `NodeControls.kt`). The terminal has no process
when the row says `process_running: false`, whatever the status is, or when an
`idle` node has ended by
[the composer's rule](#mobile-node-controls-and-tap-to-answer). A missing field
closes nothing by itself.

The status alone does not say it. The server writes `spawning` before it
prepares the worktree and starts the process, and polls answer with
`process_running: false` until the process exists. A Circuit step can set
`completed` or `running` on an agent without a process, and `awaiting_input`
stays when the process ends while a Circuit delivers a follow-up prompt. An
agent that a step set to `completed` also keeps that status after Buildmesh was
closed and opened again.

In the browser a live event can be newer than the row's `process_running`. When
it says that the agent is `running`, `ready` or `awaiting_input`,
`withLifecycleEvent` drops an older `false`, so the value is unknown until the
next read. Android does not patch rows from events.

While the terminal has no process:

- No key, paste or composed text goes to the socket. Compose keeps its draft,
  and Insert and Send are off.
- A notice above the terminal and in the Compose sheet says that the process is
  not running. It holds Resume or Restart by the same rules as the detail
  screen. When it offers neither and the provider list has loaded, it names the
  desktop for `idle`, `suspended`, `error` and `lost`: the desktop starts an
  `idle` agent when it shows its terminal, and draws a start button over the
  terminal for the other three. For the remaining statuses it names nothing.
  Until a starting node has a process it says "not running yet" in neutral
  colours.
- The socket stays open. The restart route starts a process at the default
  terminal size, and a resize without a process is dropped, so the client sends
  its size when the terminal takes input again and when `process_running` becomes
  true.

In the browser, `LiveTerminal` in `src/mobile/App.tsx` owns the row that the
terminal reads. From the detail screen it starts with the row shown there.
`useLiveNode` refreshes it every five seconds and after a live lifecycle event
for the node, and drops a read that started before a newer event or restart
answer. `TerminalScreen` itself polls nothing. For a row without a process,
unless the agent is starting, `LiveTerminal` also reads the harness list for the
notice, one request at a time, until it has the list. After a failure, or after
15 seconds without an answer, the next such row starts the read again; a refused
session leads to Connect instead. Leaving the screen cancels its pending reads
of the row and of the list.

Text is still lost when it is sent before the phone knows of the exit. The
server notices an exit up to about half a second after it happened and then
publishes an event. A kill publishes none, so the phone learns of it from its
next poll.

Long or dictated text belongs in the **Compose** sheet rather than the former
footer line composer. Insert writes the text as one paste, using
bracketed-paste markers when the terminal has enabled that mode; Send inserts
the same paste and then sends Enter after the same one-second gap the native
client uses. Regression coverage lives in
`tests/unit/mobile-terminal-input.test.ts`,
`tests/unit/mobile-terminal-input-screen.test.tsx`, and the real-browser
`tests/e2e/mobile-terminal-input-verify-smoke.spec.ts`, which also asserts that
replayed device-attribute and cursor-position queries produce no input frame.
A terminal without a process is covered by
`tests/unit/mobile-terminal-process-ended.test.tsx`,
`tests/unit/mobile-app-terminal-row.test.tsx` and
`tests/e2e/mobile-terminal-process-ended-verify-smoke.spec.ts`.

## The phone's terminal bounds unparsed output

xterm parses `write` asynchronously and does not cap the payloads waiting on
that parse. A PTY frame is up to 32 KiB and can arrive faster than the parser,
so handing each frame straight to `write` retains one unparsed payload per
frame until the stream stops. The browser screen and the Android WebView both
feed those frames through the desktop `TerminalWriter` first. It keeps at most
four bulk parses in flight and holds the rest behind a 4 MiB and 4096-chunk
cap, dropping the oldest chunk. A keystroke-sized chunk still skips the queue.
The browser screen disposes its xterm when the user leaves, because that
terminal belongs to the visit; leaving also unregisters the writer and releases
the scroll listener. The budgets are the ones in
[Terminals](terminals.md#pty-output-streaming-issue-1385-1393).

## Mobile terminal socket lifecycle

The mobile terminal socket is a **separate** fanout (`http::ws`), keyed by node id in one
process-global map, and it treats three lifecycle facts as distinct. **Process exit and
restart** — `kill_session` / PTY EOF / `clear_scrollback` — drop the retained bytes and
**keep** the channel: a restarted agent comes back under the same node id, and the terminal
context a phone reconnects to is intentional. **Permanent node deletion** retires the whole
entry, and that retirement happens only *after* the row delete commits
(`node_teardown::release_after_delete` for the mesh cascade, an explicit
`http::ws::retire_pty_channel` after `delete_agent_node_enqueueing_removal` in
`agent_node::delete`), because retiring records a tombstone that refuses channel creation —
a tombstone applied to a row that survived a failed delete would strand a live node. The
cascade learns which ids to retire from `DELETE ... RETURNING id` rather than a pre-delete
SELECT, so a node created between a snapshot and the delete is not orphaned.

Whether a channel may be created at all is decided by the `agent_nodes` row, which survives
a process restart; the in-memory tombstone set (`RetiredFence`, a `HashSet` for O(1) lookup
plus a `VecDeque` for bounded FIFO eviction) only closes the in-process window where a delete
commits between that check and the create. `handle_ws_connection` therefore refuses an id with
no row before it creates anything, which is why a phone that auto-reconnects to a node deleted
while the app was closed cannot conjure an immortal channel per reconnect. The fence is
consulted under the `KNOWN_NODES` write lock, and `retire_pty_channel` takes both locks in the
same order while holding both, so a create either happens entirely before a delete (and is then
removed) or entirely after it (and sees the tombstone).

Fanout payloads are `Bytes` chunks of at most 32 KiB: when a live receiver exists, the fanout
path allocates a payload chunk once and distributes cheap `Bytes` handles to the ring and
subscribed receivers, and the socket path moves a chunk into the frame without copying. The
retained history is a separate byte `VecDeque` and is *not* one of those sharers — only
ring-to-receiver sharing scales with subscriber count. History append and the receiver check
are one node-map critical section, so a no-receiver batch skips the fanout payload copy without
losing reconnect history, and a subscriber racing it is covered either by the live send (when
it subscribed first) or by the history snapshot (when it subscribed after). Empty, unknown, and
retired-channel output pays no fanout copy. The ring's slot count is *derived* from a per-node
byte budget rather than picked as a bare slot number, so a subscriber that stops draining is
capped by the budget instead of slots times batch size. `send_pty_output` is not a
channel-creation path: it drops output for an unknown node and trims an oversized write before
copying it into the history rather than spiking the buffer to the size of the whole write. A
subscriber that lags past the ring recovers by replaying the history tail. Pins:
`retiring_a_deleted_node_releases_its_channel_and_its_allocations`,
`a_create_racing_a_retire_never_leaves_a_channel_behind`,
`a_node_deleted_before_startup_is_refused_and_creates_no_channel`,
`an_evicted_tombstone_does_not_reopen_the_channel`,
`a_process_exit_keeps_the_channel_so_a_restart_reuses_it`,
`deleting_a_node_closes_its_live_terminal_socket`,
`reconnecting_to_a_deleted_node_closes_instead_of_resurrecting_it`,
`a_reconnecting_client_replays_history_then_receives_live_output`,
`a_slow_subscriber_pins_at_most_the_byte_budget`,
`repeated_node_lifetimes_reclaim_every_entry`,
`output_without_receivers_is_retained_without_a_fanout_copy`,
`empty_unknown_and_retired_output_do_not_copy_fanout_payloads`,
`fanout_copying_tracks_receiver_connect_and_disconnect_during_output`.

## Mobile-route wire fixtures

A mobile route's JSON shape is a contract, but the phone's tests used to mock the
desktop with bodies written by hand in the shape the *client* assumed. When the
desktop changed a response, those fixtures kept passing: the issues feed moving
to `{items, completeness}` (issue #2024) crashed the Issues screen, and the
mesh-scoped Create PR and saved Launch Configuration launches broke — issue
#2318 records that the Android tests stayed green throughout. The web client is
protected because it imports the ts-rs generated types; the phone had no
equivalent.

The canonical mobile-route fixtures (issue #2318) close that hole. One Rust
module, `http::mobile_wire`, builds one canonical sample of each mobile-route
body the phone reads and sends **from the Rust wire type the route actually
sends** and pins it as a committed JSON fixture under
`android/app/src/test/resources/mobile-wire/`. The Android JVM tests and the
instrumentation dispatcher read those fixtures instead of inline strings.

- **The gate is a test.** `committed_mobile_wire_fixtures_match_the_rust_wire_types`
  compares every committed fixture against a fresh serialisation of the Rust
  type and fails when they differ, so a wire change that was not regenerated
  fails `cargo test` instead of passing quietly. Regenerate with
  `cargo test --lib http::mobile_wire -- --ignored` (run in `src-tauri/`).
  `the_fixture_directory_holds_only_derived_fixtures` fails when the fixture
  directory holds a file no Rust type produces, so a fixture left behind by a
  rename fails the suite too instead of riding along with a passing
  comparison.
- **A route body needs a named type.** An anonymous `serde_json::json!` literal
  carries no type for a fixture to be derived from, so a rename inside it would
  go unnoticed. `routes::git::GitBranchResponse` and
  `routes::git::GitHubAuthStatus` exist for that reason: the phone reads
  both bodies, and an untyped literal would have left them unguarded.
- **Request bodies are pinned per variant.** A saved Launch Configuration
  travels as `configuration_id` beside its Spawn Option, a proxied option has
  no configuration of its own, and the mesh default sends neither — three
  different bodies on the same route, each with its own fixture.
- **Relay has its own routes.** The cross-Mesh stream, Fleet Rollup, shared
  read cursors and the `Resync` event are described in [relay.md](relay.md).
  The mobile SPA and the Android client do not call them yet.
- **The Mesh Channel bodies are in the set.** `room_messages`,
  `room_send_request`, `room_send_outcome`, `companion_task`,
  `companion_respond_request` and `mesh_github_url` are derived from the Rust
  types the room, Companion and GitHub-URL routes send, and the Android client's
  tests read them. `saved_prompts` is derived from `SavedPrompt` for the
  desktop prompt library both phone clients list.
- **Scenario data stays a scenario.** The canonical fixture is one sample; a
  test that needs a truncated feed or a mergeable pull request overlays its own
  values on the fixture's envelope, so the key set still comes from the Rust
  type.

Renaming a field in a Rust mobile-route response therefore fails the Rust gate
and then fails the Android test against the client that has not caught up, with
no hand-edited Android fixture anywhere. See
[Android development](android.md#mobile-route-fixtures) for the Android-side
wiring.

## Phone settings and self-service revocation

Both phone clients reach **Settings** from the gear action in the home app
bar; it is a step with Back, not a fourth bottom destination. It names the
paired desktop origin and offers:

- **Revoke this device** — confirms, then calls `POST /api/session/revoke`. The
  Admin route resolves the calling device from the same credential walk and
  deletes that device row, kicks its live WebSockets and clears `bm_session`
  with `Max-Age=0`. The root token is not a device session, so that route
  answers it `403`.
- **Forget this desktop** — confirms, then calls `POST /api/session/forget`.
  The route clears the browser's `bm_session` cookie with `Max-Age=0` without
  deleting the device row; the desktop's Authorized Devices panel still owns
  server-side revocation for forgotten browsers.
- **Switch desktop** — accepts another desktop's address or invitation URL and
  navigates to it. It does not clear this origin's site data, so this desktop's
  pairing and preferences remain when the user returns.
- **Agent needs you** — an optional browser notification toggle stored in
  `localStorage` under `buildmesh.mobile.notifications`. Turning it on asks for
  the Notification API permission; a denied or unsupported permission keeps it
  off and explains the recovery. While it is on, the app watches `/ws/events`
  and posts one tagged notification per node when an `agent-lifecycle` event
  reaches `awaiting_input`, fetching the node's name for the title. The page
  must be open for browser notifications to arrive; the preference is off by
  default.

## Mobile display preferences

Both phone clients expose the same display controls in Settings and restore
them on launch:

| Preference | Values | Browser | Android |
|---|---|---|---|
| Appearance | System (default), Light, Dark | `buildmesh.mobile.display`, `data-theme` on `<html>` with a live `prefers-color-scheme` listener | `display_preferences` SharedPreferences, `BuildmeshTheme` via `isSystemInDarkTheme()` |
| Text size | 100%–150% in 10% steps | `--mobile-text-scale` on `<html>`; stylesheet and inline `textSize()` sizes multiply by it, and `--ui-text-scale` takes its value for the components shared with the desktop | `fontScale` multiplied through `LocalDensity`, leaving `dp` geometry fixed |
| Reduce motion | Off by default | `data-reduced-motion="true"` plus the system `prefers-reduced-motion: reduce` query | `LocalReducedMotion` stops the glyph motion and sets the theme's motion behavior |

The browser's `:root[data-theme="light"]` block mirrors the desktop light tokens
in `DESIGN.md`, the terminal follows the active appearance through the same
light and dark palettes, and the Android `LightMeshColors` palette mirrors the
same values. `MeshColors` in `Theme.kt` delegates to the active palette so
Material surfaces, cards, text and status colours switch together. The values are pinned
by `tests/unit/mobile-display-preferences.test.ts` and
`tests/unit/android-token-mirror.test.ts`, and documented in
[DESIGN.md](../../DESIGN.md#typography). The browser stylesheet also declares
the mobile type scale as `--mobile-type-*` tokens (13/15/16/12/11/10px) that
`src/mobile/textSize.ts` consumes, mirroring Android's `MeshTypeScale`; both
are pinned by `tests/unit/mobile-type-tokens.test.ts` and
`tests/unit/android-token-mirror.test.ts`.

## Phone capture parity and Jump

- **Dictation on the browser** — the browser Capture composer has a Dictate
  control backed by `SpeechRecognition`/`webkitSpeechRecognition`. Final
  transcripts append to the editable draft with a single separator, preserving
  existing line breaks. Permission, no-speech, missing-microphone and network
  failures leave the draft intact and show how to recover; a browser without
  speech recognition explains that typing or the keyboard microphone still
  works. `src/mobile/dictation.ts` owns the transcript and error mapping.
- **Saved prompts** — `GET /api/prompts` (Admin) returns the desktop's
  `SavedPrompt[]`. `POST /api/prompts/save` takes `SavePromptRequest` (no `id`
  creates, an `id` replaces) and answers with the stored `SavedPrompt`;
  `POST /api/prompts/delete` takes `DeletePromptRequest` and answers 204. Both
  are Admin and share the desktop command's validation and store. A refused or
  failed write is a 400 with the reason; 503 means the preferences store could not be opened. A
  successful write emits `saved-prompts-changed`, so an open desktop Prompts tab re-reads.
  The browser Capture screen lists saved prompts and the built-ins from
  `src/lib/promptLibrary.ts`; picking one replaces the prompt text, and the
  browser does not call the write routes. Android has the
  [full library](android.md#prompt-library). Neither offers the Mesh setup
  prompt (`MESH_SETUP_PROMPT_ID`), which only the desktop can start because it
  grants the setup agent its access. An older desktop that answers
  `{"error":"not found"}` reports that saved prompts need an updated desktop
  while keeping built-ins usable.
- **Jump/search** — the node list app bar's search action opens a Jump screen
  (also reachable on Android from the app bar's search action). It loads meshes,
  nodes, each mesh's open issues and open pull requests through the existing
  routes, then searches titles, numbers, branches, labels and mesh names. A
  result opens the mesh filter, issues screen filtered to that issue, pull
  request focused on that number, or the agent node. Per-mesh GitHub read
  failures are reported beside the results without hiding the readable meshes.
  In the browser, meshes and agents are searchable at once; each mesh's issues
  and pull requests join as they arrive, four requests at a time.
