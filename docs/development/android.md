# Native Android client

Status: current. The `android/` Gradle project is a Kotlin and Jetpack Compose
remote client for the existing Buildmesh mobile HTTP API. Android 8.0 (API 26)
and later are supported; the build targets Android 16 (API 36).

## Build and install

Install JDK 17 or newer, Node/npm, and the Android SDK with platform 36 and
build tools 35.0.0. Run `npm ci` at the repository root. Set `ANDROID_HOME`, or
set `sdk.dir` in ignored `android/local.properties`. Android Studio can open
`android/` directly. The committed Gradle wrapper selects Gradle 8.12.

From the repository root on Windows:

```powershell
android\gradlew.bat -p android assembleDebug testDebugUnitTest lintDebug
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

On macOS/Linux, use `bash android/gradlew -p android` with the same tasks.
The pre-build task bundles the terminal with the repository's existing xterm
dependencies; it requires npm dependencies to be installed. Generated assets,
Gradle caches, APKs and machine-specific SDK paths are ignored.

The debug APK is suitable for local installation. The Android workflow produces a
debug APK, executed JVM test report and strict lint report on relevant changes.

## Release signing and distribution

Signed APKs are published on the GitHub Release beside the Windows installers,
as `Buildmesh_<version>_android.apk`. The `Release` workflow builds and signs
it with a developer-owned key held in repository secrets; **no key or keystore
is stored in this repository**, and the `release` build type is unsigned
whenever those secrets are absent.

Three repository secrets are required (Settings -> Secrets and variables ->
Actions):

| Secret | Contents |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the `.jks`, base64-encoded (`base64 -w0 < release.jks`) |
| `ANDROID_KEY_ALIAS` | the key alias inside that keystore |
| `ANDROID_KEY_PASSWORD` | the keystore and key password |

Generate the keystore once and keep the file outside the repository:

```powershell
keytool -genkeypair -v -keystore buildmesh-release.jks -alias buildmesh \
  -keyalg RSA -keysize 2048 -validity 10000
```

Set each secret from a shell that stores the exact bytes, for example
`base64 -w0 < release.jks | gh secret set ANDROID_KEYSTORE_BASE64` in Git Bash
(piping avoids leaving a base64 copy of the key in the working tree). Do not
pipe a string from Windows PowerShell 5.1 (`$s | gh secret set ...`): it
appends `\r\n`. That broke the first v1.4.1 run, where the job failed with
`base64: invalid input` after the Windows release was already in draft. The job
now strips trailing whitespace from the keystore secret and trailing newlines
from the alias and password before using them, so a secret stored that way no
longer fails the job, but set them cleanly anyway. If a run does fail, re-set
the secrets and run `gh run rerun <run-id> --failed`; the run id is required in
a non-interactive shell.

Until those secrets exist the Android job emits a visible warning and the
release ships Windows-only; it does not fail the release, because by that
point the Windows build has already been published and failing would strand
it as a draft.

The APK takes its `versionName` and `versionCode` from `package.json` rather
than a literal in `build.gradle.kts`, so it cannot disagree with the installer
next to it: `versionCode` is `major * 10000 + minor * 100 + patch`, which
leaves room for 100 patch releases per minor. At a release tag the manifest
holds the bare `X.Y.Z`, so the APK reports exactly that.

Two deliberate choices in the `release` build type:

- **No R8 minification or resource shrinking.** `lintVitalRelease` runs, but
  minification stays off until keep rules are written and verified against the
  live device suite, which would otherwise silently strip the WebSocket and
  Compose paths this app depends on.
- **Not added to `latest.json`.** That feed is the Tauri updater and covers the
  Windows and macOS desktop clients; the Android client updates by sideloading
  a newer APK.

### Getting the APK onto a phone

The desktop's Remote Access modal has an **Android app** tab whose QR code is
a direct APK download; `src/components/RemoteAccess/androidApk.ts` chooses it
from the desktop's own version:

| Desktop version | QR target |
|---|---|
| Release, `X.Y.Z` | `releases/download/vX.Y.Z/Buildmesh_X.Y.Z_android.apk`: the APK from the same release, so the phone speaks the desktop's mobile API even after a newer release ships |
| Between releases, `X.Y.Z-0` | `releases/download/android-dev/Buildmesh_android_dev.apk`: the rolling development build |

The `Android development build` workflow (`.github/workflows/android-dev.yml`)
runs on a push to `main` that touches an input of the APK (`android/`, `src/`,
the Android generators, the npm manifests or the workflow itself). Like
`release.yml`, it first calls `verify.yml` on that pushed commit, and
its `publish` job `needs` that run. `publish` builds the APK, checks it with `apksigner
verify` (an unsigned `assembleRelease` would otherwise succeed), and swaps it
into the `android-dev` prerelease: the new asset is uploaded under a temporary
name, then renamed over the old one, so the QR target is missing only between
the delete and the rename. A failed verification publishes nothing; the next
passing push does. Same key, same `applicationId`: a phone can move
between release and development APKs without uninstalling, and keeps its
pairing. A between-release build shares its `versionCode` with the release it
precedes, so the next release installs over a development build; installing an
older release over a newer development build is a downgrade Android refuses.

A release desktop's QR assumes its release carries an APK. `release.yml` ships a
release without one when the Android signing secrets are missing; that QR then
returns 404, as the development QR does until the workflow's first run.

The prerelease is published with `--latest=false`, so the `releases/latest`
feed the desktop updater reads never resolves to it. Its `android-dev` tag sits
on a parentless anchor commit that the workflow creates once and never moves:
a tag on `main` would become what `git describe --tags` reports, and a moving
tag would make `git fetch --tags` refuse to update local copies. When the
signing secrets are absent the workflow warns and publishes nothing.

The release APK is published with a sidecar `<name>.sha256`. `SHA256SUMS.txt` covers the
Windows installers, and the macOS legs publish their own
`SHA256SUMS-macos-<arch>.txt` manifests, because that file is written before this
job runs.

## Pairing and transport

Enable Remote Access on the desktop. In the Android app choose **Scan pairing
QR**, scan the desktop's Connect QR, and choose **Pair with desktop**. The same
QR still works in the browser. Its fragment carries `pair` and, for HTTPS,
`ca`, the SHA-256 fingerprint of the desktop root CA. Older desktops require
pasting the Root CA fingerprint into the app along with the full pairing URL.

Every QR the desktop renders in that modal — connect, Android app, Android
certificate and iOS certificate — must be dark-on-light. The scanner binarises on luminance through
ZXing's `HybridBinarizer`, which assumes dark modules on a light background and
has no inverted fallback. An inverted code throws `NotFoundException` on every
frame, so the camera preview runs and never decodes and the user sees no error,
only a scanner that never responds.

An isolated bootstrap client downloads only `/install-cert.der`, without
credentials, cookies or redirects. It checks certificate validity and hostname
and verifies the downloaded root against the fingerprint obtained from the
desktop QR. The authenticated client then uses a normal X.509 trust manager
anchored solely at that root, with normal hostname verification. Invitations
are never sent before that trust check. Leaf renewal under the same root works;
root rotation requires fresh pairing. No system CA installation is needed.

`POST /api/pair` exchanges the invitation for the existing HttpOnly
`bm_session` cookie. The app stores origin, CA and cookie in an atomic,
AES-GCM-encrypted private file; its key lives in Android Keystore. Cloud backup
and device transfer exclude app data. Desktop Authorized Devices remains the
revocation authority. **Forget this desktop** clears this phone's credential;
it does not revoke the server record.

Which failures may clear that credential is narrow, because the desktop's two
auth statuses mean different things (issue #2317). A 401 is the desktop's
verdict on the credential — `auth::authorize` answered because no valid device
token was presented — so a 401 from a data route, or a 401/403 from the
`/api/session` restore that re-presents it, returns the phone to pairing. A 403
is a request the desktop refused *after* the device authenticated (a PR create
naming a node from another mesh, a route outside the credential's scope), so it
becomes an ordinary error message and the stored session survives. A network
failure is not a verdict on the credential and retains it for retry.

There is deliberately no recovery refresh here. The browser client re-mints its
cookie from a separate `localStorage` token because the browser hides that
HttpOnly cookie from JavaScript
([mobile.md](mobile.md#session-cookie-recovery)); the cookie stored on the phone
*is* the device token, and `/api/session` mints that same token back, so
re-minting hands the device the credential it already presented and does not
recover a rejected one. The sockets follow the same split: a refused WebSocket
upgrade (403 for a ticket minted for another target, 401 for one that expired or
was already used) reconnects with a fresh ticket rather than revoking the
device, and `/api/ws-ticket`, which authorizes before it mints, is where a
revoked device does say so.

Cleartext is permitted only for loopback development and the Android emulator's
`10.0.2.2` host alias. Remote HTTP invitations, embedded URL credentials,
query-string invitations and redirects are rejected. Deep links use
`buildmesh://pair?url=<encoded-full-invitation>` and only populate the pairing
form; they do not authorize or pair automatically. A deep link is consumed once
— `MainActivity` clears the intent it arrived on — so the pairing form keeps
the URL in its own saved state, which is what survives a rotation or a process
recreation.

## Screens and ownership

The native UI maps the Desktop dark palette from `src/App.css` across all
Material colour roles in `Theme.kt`, and `LightMeshColors` mirrors the desktop
light palette for the system-aware light appearance. `MeshColors` delegates to
the active palette, so surfaces, text, borders and status colours switch
together. Selected controls use cyan on the selection surface; panels, menus
and navigation retain the neutral surface steps. Geist is bundled in the APK,
including its SIL Open Font License, so typography and the wordmark work
offline. Controls keep Android touch targets with 8dp corners, 10dp cards and
fields, and 12dp dialogs.

Pairing and the home app bar show the full Relay badge beside the lowercase,
two-colour `buildmesh` wordmark. Detail screens retain their contextual titles.
The adaptive launcher icon uses the compact Relay mark, with a transparent
monochrome silhouette for Android's themed icons. The vector resources
are generated from `docs/brand/` by `npm run brand:build -- --android-only`;
edit the canonical SVGs rather than native copies. `DisplayPreferences.kt`
stores System/Light/Dark appearance, a 100%–150% text-size value in 10% steps
and a reduce-motion switch in `display_preferences`; `BuildmeshTheme` applies
them through `LocalDensity` (text-only scaling), `LightMeshColors` and
`LocalReducedMotion`. `MainActivity` sets the initial edge-to-edge bar styles
from the saved choice and the phone's night mode, and `BuildmeshTheme`
re-applies the matching transparent `SystemBarStyle` and light or dark bar
icons whenever the active appearance changes; `values` and `values-night`
supply the matching launch-window theme. The decision is recorded in
[ADR 0077](../adr/0077-android-follows-phone-appearance.md).

A sheet, dialog or menu opens a window of its own, which starts from the phone's
text size and drops the app's. Open one through `MeshBottomSheet`,
`MeshAlertDialog` or `MeshDropdownMenu` in `MeshWindows.kt`, which carry the
app's text size over, never through the Material composable. The dialog also
scrolls its text, so its buttons stay in view.

Compose owns the unified Agents home (phone list and wide split), mesh selection,
node details and replies, Relay, the Mesh Channel conversation and composer, Capture,
issue spawning, archive import/resume, changed files, selectable diffs,
mesh-branch PR creation and settings. Settings also
owns the appearance, text-size and reduce-motion controls, the background
notifications switch and the browser-independent forget/retry actions. Task
capture retains its native dictation action and opens the
[prompt library](#prompt-library); the app bar's Jump search reaches
meshes, issues, pull requests and agents. The background notification watch is
described under
[Background agent notices](#background-agent-notices). Launch selections come
from the backend menu, including saved configurations and capability filtering.

### Navigation

The shell (`BuildmeshApp.kt`) separates *destinations*, which a person moves
between at will, from *steps*, which they enter by tapping and leave with Back.
The destinations are **Agents**, **Relay**, **Capture** and **Usage**
(`Destination`), as in [DESIGN.md](../../DESIGN.md#mobile-patterns); the
browser's `MobileNav` has no Relay. Relay's icon carries an amber count of the
nodes and Circuit Runs that need you, and no badge at zero. They sit in a bottom navigation
bar on a phone; Capture's icon sits in the bar's only accent pill
(`MeshColors.accentRest`).

`WindowLayout.kt` holds every layout threshold. The shell measures the window
once and provides the answer as `LocalWindowLayout`, so the navigation, the
panes and the screens inside them cannot disagree:

| Field | When | Effect |
|---|---|---|
| `wide` | 600dp or wider | The rail replaces the bar; Agents shows `MeshDirectory` beside `AgentsHome` |
| `listBeside` | 840dp or wider, or a separating vertical hinge with room on both sides; never when `short` | An opened agent, its terminal, changes, diff and pull request keep `AgentsHome` beside them |
| `short` | Lower than 480dp | 48dp app bar that hides while the keyboard is open, one key row in the terminal, inline Send |
| `hinge` | A half-opened fold | The leading pane ends at the hinge and the gap covers it |

`WindowLayoutTest` pins the thresholds, and
`AppNavigationTest.aLargeWindowKeepsTheAgentListBesideTheOpenedAgent` the two
panes. Screens outside those panes stop at `ReadableWidth` (760dp). The insets
are the system bars and the display cutout together; the shell consumes them, so
a screen's own `imePadding()` adds only what the keyboard covers beyond them.

A diff is selected in blocks of 100 lines. A lazy list drops rows that scroll
away, and a selection that spans dropped rows would be copied without them.

The Channel needs 560dp of height before it stacks its header, tabs and
composer, which take 330dp; a flip phone's cover is below that as well.

`MainActivity` declares the size, orientation and keyboard changes it handles
itself. A rotation or a fold re-lays out the same composition, which keeps the
terminal's WebView, its socket and unsent input. A screen that changes from one
column to two keeps its content at one place in the composition (`ColumnPair`),
because content that moves between two branches loses its open dialogs. A theme change still recreates
it.

Only destinations carry the bar, and the rail also stays beside an agent that
has the list beside it; otherwise a node, its
terminal, changes, diff, pull request creation, issues, pulls, archive, chat,
settings and Jump are full steps with Back
(`AppNavigationTest.homeListsAgentsAndOpeningOneHidesTheBarUntilBack`).

Settings is reached from the gear action in the home app bar, not from the
bottom bar; Back returns to Agents, which keeps its filter, search and scroll
position (`HomeListState`, which the list beside an opened agent shares). Choosing **Agents** again scrolls it to the top. Capture is a destination rather than a
floating button: the phone home has no FAB, and the rail keeps Capture
alongside Agents and Usage. A mesh heading's **New agent** split button opens Capture
with that mesh (and the chosen launch) already selected; the bar remains and
system back returns to Agents.

Back climbs one step: terminal, changes and PR creation return to the node,
diff returns to changes, Jump returns to where it was opened, and everything
else (Capture, Usage, a step reached from home, settings, chat, issues, pulls,
archive, a node) returns to Agents. A step or Capture opened from Relay returns
to Relay instead, and so does Agents when a Relay command or link opened it;
choosing a destination in the bar, or opening an agent from a notification, ends
that. Opening an agent also selects its mesh
(`openNode`), so the wide split pane and Capture keep the agent's mesh.
Rotating or unfolding into a wide window turns home into the list-and-agents
split layout.

Text shared to Buildmesh from another app opens Capture with the text under any
unsent prompt (`sharedPrompt` and `appendToDraft` in `MainActivity.kt`). It
waits for pairing when the phone is not paired, and starts nothing by itself. A
restored activity, or one reopened from Recents, ignores the intent it was
started with (`sharedPromptOf`), so the text is not added again.

The phone home (`AgentsHome`) is the converged list: summary strip
(`SummaryStrip` — Need you / Running / All), search field, attention first
(`Check these first` problems, `Circuit Runs need you`, then the
`Waiting for input` deck) and then each mesh under a shared `SectionHeading`
with its colour swatch. A node shown in an attention section is not repeated
under its mesh; a search or the Running filter lists plain rows under their
mesh instead. Android keeps a paired Circuit group as one bracketed row under
its mesh and leaves its members out of the attention sections and deck. A mesh
heading carries one tonal **New agent** split button and a More button opening
`MeshActionsSheet` (New blank node when a terminal launch exists, Channel,
Pull requests, Archive, GitHub Issues). Empty home and list states use the
shared titled `CenterNote` copy (`No meshes yet`, `Nothing needs you right
now`, `No agents match`), and `CenterNote` is also used for the Issues, Changes,
Archive and Usage empty states. Like the desktop sidebar, meshes with
non-archived nodes come first; both bands preserve saved mesh order. On a wide
window `MeshDirectory` keeps that band order and shows each mesh's wrapping
status dots and count under an **All meshes** card, which is selected first.

Chat (`screen == "chat"`) is a full step opened from a mesh's More sheet: its
app bar carries the mesh's name, Back returns to Agents, and an agent's name in
the conversation opens that node while a file path opens that node's changed
files, because the phone has no editor.

An `awaiting_input` node that carries a request is pinned in the deck above
the mesh sections, with what it asked, its mesh and branch, its provider mark,
and the one action its request supports. A permission request is shown in full,
because the card can approve it. That action is read from the observation rather than the
bare status (issue #1966): a `permission_requested` request is answered with
the desktop semantic-turn banner's own `Allow (Y)` / `Deny (N)` pair —
`Approve (Y)` / `Deny (N)` when the turn is a `command_confirmation` —
sending the same `y\r` / `n\r` keystrokes, while a question or an
unclassified request offers the node's reply composer. Each enumerated answer
is a tap that fills that composer on the node detail screen (the deck hands the
choice into the node's draft) without sending a keystroke, and **Open to
answer** / **Open to respond** opens the node detail screen, not the terminal.
Both controls disable while a reply is in flight and retire only once the
desktop accepted it; a send that fails signals the card, which clears the
in-flight marker and hands the controls back instead of showing "Sending…"
until the desktop replaces the request. State is keyed by the request rather
than the node, so a node that asks again arrives with live controls. On a wide
window the deck stays in `AgentsHome` beside the mesh list. The dashboard
refreshes by pull-to-refresh as well as through the app-bar action, and the
app-bar progress bar belongs to the first load and to a read the user asked
for — the five-second poll does not pulse the chrome. The bar overlays the
content instead of pushing it down.

A read that cannot reach the desktop keeps the last snapshot and sets
`RemoteState.stale`. The app bar's second line then reads `Desktop unreachable ·
updated 3m ago` (`StaleWorkspaceLine`) until the desktop answers; dismissing the
error notice does not hide it, and later failed polls do not raise the notice
again. Where that copy does not fit, the line shortens to `Unreachable · 3m ago`.
Above 110% text a mesh heading's **New agent** button drops to its icon so the
mesh name keeps its room. Only a network failure counts (`isNetworkFailure`): a 401 still returns
the phone to pairing, and any other HTTP error is shown as an error.

A node whose harness reports `capabilities.structured_chat` as `projected` or
`native` opens as an [Uplink](#uplink). Every other node, including one from a
desktop without that field, opens the page described here.

Node detail opens with the app bar naming the agent once and its status
beneath. A waiting request (`Agent request`, suggested answers) comes first;
otherwise the **Right now** [Node Glance](node-glance.md) card
(`NodeGlance.kt`) leads, read while the screen is resumed. Provider and branch
follow, then an **Agent controls** section keeps the desktop's node actions
visible: **Rename** with an inline name field, **Restart agent** for a failed
node, **Resume agent** for a suspended one, and for an Idle one Resume when it
has a stored session id and Restart when it does not, each only where the provider row
declares `supports_resume` (`NodeControls.kt`, failing closed), and **Close**
with the same confirmation the swipe uses. The desktop's refusals — the shared
rename validation, the unresumable-harness sentence and a failed spawn — are
shown in its own words, and the confirmation dialog keeps its text while the
close is sending. The row leaves the home list only after the desktop
acknowledges the close; a refusal keeps it. The swipe stays a shortcut to the
same confirmation. Above the controls, **Open terminal** is the full-width primary
action, with **Review changes** and **Create pull request** sharing the next
row and **Start review…** beneath them; Circuit run and pull request panels
follow the controls, and a run that needs you comes before the glance. From
640dp the controls and panels form a second column. `Create pull request` is Android-only on node detail; the browser's
node pull request panel is read-only. The reply composer is pinned under the
scrolling page with one accent-filled **Send reply** button; when the agent is
busy or the screen is not accepting a reply, the composer stays visible and
disabled with the copy "Available when Ready". For an Idle agent whose process
has ended (`processHasEnded` in `NodeControls.kt`, see
[mobile node controls](mobile.md#mobile-node-controls-and-tap-to-answer)) the
copy is "Resume the agent to reply", "Restart the agent to reply", or "Start it
on the desktop" when neither control is offered. Each enumerated answer is an outlined button that fills that composer
and saves the draft without sending anything; Send reply remains the only
keystroke delivery.

Usage shows its progress bar for the first load and for reads the user asked
for; its minute poll is silent.

Issues, Archive, Changes, Pull requests and Usage refresh by pulling down,
the gesture an Android user reaches for, and the pull re-reads that screen's
own routes once. A listing screen offers no second, in-list refresh control:
the app-bar action is the shared recovery affordance the error notice points
at, and a failed read keeps its own **Retry** above the fold, so recovering
does not depend on scrolling. One indicator belongs to one gesture — the pull
owns the indicator it shows, and the app-bar action keeps the thin progress
bar — so a single gesture does not drive two spinners at once.

Pull requests, Issues and Archive live behind each mesh's More sheet,
including when that mesh has no open agents.
The home mesh sections use compact rows for their agents, with the desktop status-circle shapes
and Circuit orbit glyphs. Circuit-linked agents share one bracket, ordered with
the representative first; each row opens that agent. Within a mesh group the
activities that need a person come first — a failed or lost agent, then a
Circuit run waiting on you, then an agent blocked on its own input — and
everything else keeps the desktop's saved order. A bracket moves as a unit: its
representative stays first, its members keep their order, and no activity
leaves its mesh group. Missing or archived
parents, cross-mesh links and cycles leave agents accessible. Desktop manual
groups remain local desktop view state.
Hold an agent row for its next steps (`NodeActionsSheet`): **Open terminal**,
**Review changes**, **Create pull request**, **Copy branch name** and **Close
agent**. Swipe an agent row toward the start edge to reveal **Close**, then tap it and
confirm to stop and remove that individual agent. Swipe back or tap the row to
hide the action; swiping alone does not close anything. TalkBack exposes the
same action without a swipe. Closing keeps the worktree and files, including
uncommitted changes. The row stays until the desktop acknowledges the close;
failures appear in the app's error banner and can be retried.
`POST /api/nodes/{id}/close` requires a paired admin session, stops the process
through the shared lifecycle and deletes the node without worktree removal.
Closing an already removed node succeeds, so retrying a lost reply is safe.
`NativeActionsTest` covers tap-to-answer
(`tappingAChoiceFillsTheComposerWithoutSendingAKeystroke`), visible close
(`closeFromTheNodeScreenRequiresConfirmationAndSurfacesRefusal`), rename
(`renameFromTheNodeScreenUsesTheDesktopWireAndSurfacesItsSentence`) and
restart/resume gating
(`restartAndResumeAppearOnlyWhereSupportedAndRefusalsShowTheDesktopSentence`);
the JVM `NodeControlsTest` covers the capability gates.
`GET /api/circuit-agent-ownerships` supplies the same ownership ledger as the
desktop sidebar, using the generated `CircuitAgentOwnership` wire type. Older
desktops without this route show standalone rows. A failed ownership refresh
retains the previous relationships while node updates continue.
Drafts persist privately on the phone, scoped to the verified desktop endpoint
and trusted certificate, until an acknowledged action succeeds. Re-pairing the
same desktop restores its drafts without exposing them to another desktop.
A saved Launch Configuration row's `id` is the configuration's id, not a Spawn
Option, so Capture, issue and pull request launches send it as `configuration_id` beside the row's own
`spawn_option_id` (the same pair the web client sends). **Mesh default** sends
neither, and the desktop resolves its own default chain.

The task prompt's **Dictate task** microphone opens Android's speech input
dialog using [`ACTION_RECOGNIZE_SPEECH`](https://developer.android.com/reference/android/speech/RecognizerIntent#ACTION_RECOGNIZE_SPEECH).
The returned transcript appends to the editable, saved Capture draft; the user
still chooses **Start agent**. Cancelling leaves the draft intact. If no speech
activity is installed or it cannot open, the form explains how to continue by
typing or using the keyboard's microphone. Recognition is provided by the
phone's speech provider, which may use its own online service; offline support
depends on that provider. Buildmesh delegates recording to that activity and
does not request microphone permission or send audio to the desktop. Pending
results retain their desktop draft identity across recreation and are ignored
after disconnecting or pairing with a different desktop.

Mesh cards, issue cards and the mesh's open pull requests carry the same split
button as the desktop spawn cluster (`SpawnSplitButton`). Issue and pull request
buttons name the mesh's pinned default, or read **Mesh default** when the app-wide
default applies, which the phone cannot see. The mesh list uses a compact **+** instead,
with that default name in its accessibility description. The chevron opens a
Material modal bottom sheet with scrollable harness/login groups and saved
configurations, preserving backend order. Capture and built-in reviewer forms
reuse that picker with a selected indicator and an explicit default choice.
Rows have at least 48dp touch targets; Cancel, Android Back and sheet gestures
respect pending-action ownership. Unavailable rows retain their reason, and an
unsigned additional login directs the user to desktop Settings. On a mesh
card both halves open Capture with that mesh and launch already selected, because
Capture is where the first prompt is written; an empty prompt opens a plain
session. Capture keeps an explicit choice that cannot take a prompt, or one that became
unavailable, and explains why; submission requires a compatible choice or an
explicit Mesh default selection. The selected row identity includes its login,
so recreation, Capture presets and retry keys retain that account. Create,
issue and PR bodies send `login_id` alongside the provider/configuration pair.
Built-in reviews send `reviewer_login_id`; saved Circuits own their reviewer.
The API catalogue carries only login selection metadata, excluding login homes
and OAuth state. On an issue or pull
request the menu offers only prompt-capable rows, and a tap starts the agent at
once, as on the desktop. `POST /api/meshes/{id}/issues/{n}/spawn` and
`POST /api/meshes/{id}/pulls/{n}/spawn` run the desktop probes'
`create_issue_node` and `create_pr_node`. The node row is returned straight
away, and its status reports the background worktree and process start. The
backend renders the issue or review prompt from the user's template, so the
phone sends only a title hint and, for a pull request, the head fields from the
feed. Archive resume accepts a Spawn Option only, so its **Resume with** picker offers
no saved configurations or replacement logins and requires a resumable option.
Archive HTTP 207 dismisses the launch dialog and reports the imported node and
launch failure, so a user can inspect the home list before attempting another import.
Pull requests are created from an Agent Node, because the create route requires
`node_id` (`create_requires_a_node_id_in_the_body`): the node screen previews `GET /api/meshes/{id}/pr/source?node_id=` and submits
`node_id` with the previewed `head_branch`, so a worktree that moved since the
preview is rejected instead of published (see the
[mobile client](mobile.md#create-pr-is-node-scoped)).

Node details also show the same-repository open PR for the live worktree
branch, with checks, review decision and mergeability. **Squash and merge**
requires confirmation, rechecks mergeability, and deletes the branch after
merging. The mesh's **Pull requests** shortcut switches between open and closed
PRs and discloses truncated results. Closed PRs are read-only: they offer no
spawn or merge control. Status refreshes while foregrounded, a pull re-reads it
on demand, and a failed read keeps its own **Retry** at the top of the list. See
[PR status and squash merge](mobile.md#pr-status-and-squash-merge)
for gates and recovery after an interrupted merge.

The client reads untyped JSON, so the resource screens (issues, archive,
changes, diff, PR source) decode a response inside their loader's error
handling, and the JSON helpers raise a readable `IllegalStateException` rather
than a `ClassCastException`. A shape this build does not understand becomes an
"unexpected response" notice with Retry
(`anIssuesResponseThisBuildCannotReadIsShownAsAnErrorInsteadOfCrashing`); a
cast that throws while composing would instead terminate the app. The issues route returns the
`{items, completeness}` feed; the client also accepts the bare array older
desktops returned.

The Issues screen preserves completeness and displays partial-feed warnings,
filters by title/number/tag, and expands body previews on tap. Its tag editor
uses the same acknowledged single-label route and Autopilot context as the
[mobile web client](mobile.md#phone-issue-triage).

Only the terminal is a WebView: it loads bundled xterm assets from
`WebViewAssetLoader`, blocks all other requests/navigation, and exposes
resize and ready callbacks. No remote page, cookie or credential enters that
WebView. Kotlin owns HTTP and WebSockets. The server's initial terminal snapshot
replaces local terminal state on reconnect; binary output retains UTF-8 decoder
state inside xterm. Kotlin owns input; the xterm display disables stdin so
replayed terminal queries cannot inject synthetic responses into the current
desktop prompt. Input controls report disconnection instead of silently
queueing keystrokes. HTTP replies enforce the server's 1024-byte encoded-body
limit. Enumerated answers are shown as guidance rather than guessed PTY keys.

### Typing goes into the agent's own input box

The phone types straight into the agent's own input box (issue #2747),
because that is where the agent's slash-command menu, `@` file completion and
Tab completion run. A separate line-buffered box under the terminal sent
nothing until **Send**, so none of them could react.

`TerminalSurface` (`TerminalKeyInput.kt`) wraps the WebView and is the soft
keyboard's target. Android 9 and later refuse focus to a zero-sized view, so a
hidden helper view cannot hold the keyboard. The wrapper also blocks focus
from reaching the WebView (`FOCUS_BLOCK_DESCENDANTS`), and xterm's textarea is
read-only with `inputmode="none"`, so Chromium has no focused field to raise a
keyboard of its own for. A plain tap on the
terminal calls `BuildmeshTerminal.focusInput()`; so does the keyboard button
at the head of the quick-key row. A plain tap is short, still and
single-finger, and is not a link tap: `attachMobileTerminalLinks` claims a
link tap by cancelling its `touchend`.

The keyboard connection asks for visible-password input with no suggestions,
which keyboards honour by committing one character at a time; each commit goes
to the socket at once. A keyboard that still holds back a word replaces the
whole word on each key, so `ImeTextStream` sends only the difference: DEL for
each changed code point, then the new tail. That keeps the agent's box equal
to what the keyboard shows. The editable is cleared after each commit, so
Backspace arrives as a key event. `terminalKeyBytes` maps key events,
including a hardware keyboard's Ctrl and Alt chords, to the bytes a desktop
terminal sends. Arrows, Home and End follow the agent's application-cursor
mode. The WebView reports that mode and bracketed paste over
`BuildmeshTerminal.modes` whenever either flips, and the desktop snapshot
replays both, so a reconnect starts from the agent's current state.

Character input turns off autocorrect, swipe typing and the keyboard's
microphone, so **Compose** opens a sheet with an ordinary text field for prose
and dictation. **Insert** pastes the text into the agent's box, bracketed when
the agent has bracketed paste on so that newlines stay in the draft. **Send**
pastes, then sends Enter as its own frame after `COMPOSE_SUBMIT_GAP_MS`: 1s,
the desktop's ordinary paste gap, because an Enter in the same burst as a
paste can be read as part of it. The draft survives dismissing the sheet.

When the agent has no process (`terminalHasNoProcess` in `NodeControls.kt`, see
[the phone types into the agent](mobile.md#the-phone-types-into-the-agent-not-into-a-separate-line-box)),
the keyboard button, Compose, the keys row and the sheet's Insert and Send are
off, as they are while the socket is not connected. An open sheet stays open
with its draft, and a key from an open keyboard is dropped without the
"Reconnect the terminal." message. `NoProcessNotice` appears above the
terminal and in the sheet. In the sheet it also shows the app's current error,
because the sheet covers the error banner. The sentence comes from
`noProcessText`. Until a starting agent has a process it says "not running yet",
and the notice uses the neutral colours. The pane sends its size again when it
takes input again and when `process_running` becomes true.

The terminal screen draws the desktop's semantic-turn banner directly above the
terminal surface, where the request is read (issue #2609). The band is read
from the node row's own lifecycle, through the same `nodeInputRequest` reader
the waiting deck uses, so both surfaces show the request the desktop shows and
in the desktop's own words. A `permission_requested` request gets the desktop's
`Allow (Y)` / `Reject (N)` pair — `Approve (Y)` / `Deny (N)` when the turn is a
`command_confirmation` — sending the same `y\r` / `n\r` keystrokes; a question
or an unclassified request shows its text and its enumerated answers as
guidance and no pair, because the band posts only the approval keystrokes and
a tap on a choice would be a guess at what the agent's own prompt selects.
The pair disables while a reply is in flight and retires only once the desktop
accepted it; a send that fails hands the controls back instead of leaving them
dead. The band takes at most half of the terminal pane. A longer request scrolls
inside it under a `Scroll to read the rest ↓` hint, with the pair on its own row
below so it stays in reach. The quick-key row below the terminal offers no bare `y` or `n`: a key
without a request in view would approve whichever prompt the agent happened to
show next.

The same row offers the keys a phone keyboard does not have that a harness
session needs from the phone, plus two one-shot modifiers. **Esc** and
**Ctrl+C** are drawn first, then the modifiers, then **Tab** and the arrows.
**Enter** ends the row and does not scroll away. An upright phone splits them over two rows (`TerminalKeyRows`), with Enter
at the end of the first, so none needs a scroll at the default text size; a
short window, an open keyboard or a pane at least 640dp wide has one row. Those keys are one tap. **Ctrl+C** stays one tap so an interrupt
does not take a second press. **Shift** and **Ctrl** apply to the next key
and then drop; tapping the same one again cancels it. **Shift** then **Tab** sends Shift+Tab, which cycles
Claude Code and Codex mode and cycles OpenCode's agent the other way.
**Shift** then **←** or **→** sends xterm's modified arrow (`ESC [ 1 ; 2 D` /
`C`), including while the agent is in application-cursor mode. That is the
chord Codex shows for focusing an async question and moving between queued
messages. **Ctrl** then a typed letter sends that control character, so
**Ctrl** then **J** is a newline in Claude Code, Codex and OpenCode, where
Enter submits, and **Ctrl** then **X** starts OpenCode's leader sequence. A
keyboard that still holds a word back does not take the Ctrl latch until it
commits a new character. Shift does not change **Enter**: Enter submits.

The terminal scrolls by touch. xterm's own scroller answers the mouse wheel
only, so the bundled WebView wires the shared touch-pan bridge described in
[Terminals](terminals.md#mobile-terminals-scroll-by-touch-through-one-shared-bridge):
a vertical drag on the terminal surface moves the xterm scrollback. The
terminal's CSS keeps `touch-action: none` on the host, so the WebView leaves
the drag to the page instead of claiming it for a scroll it does not have.
Older output is often the only way to read what an agent did, and the soft
keyboard shrinks the pane to the point where scrolling is the only way to keep
reading — so the pane also reports when the viewport leaves or returns to the
live tail (`scrollState` over the `BuildmeshTerminal` bridge) and offers a
**Latest** control at the end of the key row while it is away from the tail.
`buildmeshScrollToBottom()` returns the viewport to the tail. The control sits
beside the keys rather than floating over the terminal because an `AndroidView`
is a real View: it draws above, and takes the touch before, any Compose
content that overlaps it.

The app bar's menu on this screen (`TerminalMenu.kt`) holds what the terminal
itself cannot offer. **Copy text…** opens the newest 1,000 lines as native text
to select or copy whole, because a drag on the terminal scrolls it;
`buildmeshText()` joins wrapped rows, so a copied command is one line. **Text
size** steps xterm's font between 8 and 22 (`buildmeshFontSize()`) and is kept
with the display preferences. The grid changes with it, so the agent's terminal
is resized. A failed read says so instead of showing an empty terminal. **Reconnect** replaces the socket, or reloads the page when it never
opened.

The ViewModel owns foreground polling and its share of the event feed. The poll reads one
snapshot (`/api/meshes`, `/api/nodes`, `/api/providers`) every 5s while
foregrounded, so it hits the desktop's provider-menu route even when nothing
changed; that route memoizes its derivation per preferences revision rather
than re-deriving per poll (see
[providers.md](providers.md#the-spawn-menu-derivation-reads-one-preferences-snapshot-and-one-alias-table)).
Refresh requests are coalesced and versioned so polling cannot starve slow
responses and older responses do not overwrite a newer event or session
(`RefreshController.refresh()` publishes only when the request's revision is
still current). The
event feed is process-wide, so the socket has one reconnect job and one owner
however many surfaces are watching it. Forgetting or revocation cancels
pending actions before their callbacks can clear drafts or navigate.
Backgrounding cancels polling; foregrounding immediately reconnects with
a new target-bound WebSocket ticket. Ticket rate limits allow one bounded retry.
Mutating HTTP requests and redirects are never automatically replayed.
HTTP requests explicitly close their connection to match the embedded server's
one-request transport; terminal WebSockets retain their separate live connection.

### The token mirror is recomputed, not hand-copied

The native client mirrors four things from the desktop and the shared
vocabulary. Each of those mirrors is recomputed from its source rather
than copied by hand:

- **The Material colour roles** live in `DarkMeshColors` and
  `LightMeshColors` (`Theme.kt`), with `MeshColors` delegating to the active
  palette. Both palettes answer to the dark and light `--color-*` tokens in
  `src/App.css`; the three status alphas — `attentionRing`, `approveBorder`,
  `rejectBorder` — answer to the mobile stylesheet's `--attention-ring`,
  `--green-border` and `--red-border-strong` tokens in both themes.
- **The type scale** lives in `MeshTypeScale` (`Theme.kt`) and answers to the
  mobile scale in [DESIGN.md](../../DESIGN.md#typography): 13px body, 15px card
  titles, 16px on text fields, 11–12px metadata, and a 10px floor for
  micro-labels. The browser stylesheet declares the same steps as
  `--mobile-type-*` tokens consumed through `textSize()`. The Material roles
  read those steps; the display and headline roles are page chrome above the
  scale.
- **The status vocabulary** is generated into
  `android/app/src/main/java/dev/buildmesh/remote/MeshStatusTable.kt` by
  `scripts/generate-android-status-table.mjs`, which reads `STATUS_CONFIG`
  from `src/lib/status.ts`. `MeshColors.status`, `workStatusShape` and
  `nodeLabel` all resolve through that table, so a status the phone does not
  know is an explicit gap — a named `Unknown status` marker with a red cross —
  rather than a muted dot with a generic label. The table's hues are the dark
  ones: `MeshColors.status` maps each to the active palette for marks, and
  `MeshColors.statusText` to the `*-strong` step for words.
- **The provider marks** are generated from `src/lib/brandRegistry.tsx` into
  `ProviderMarkTable.kt` and the `provider_*` drawables by
  `scripts/generate-android-provider-marks.mjs`. After changing a brand, run
  `npm run android:provider-marks`; the Android build runs its `--check`.

**Gate:** `tests/unit/android-token-mirror.test.ts` recomputes all of them
against their sources and fails when they drift, including the light palette
against the desktop light tokens and the mobile light surfaces. It also
computes both Android palettes against the shared WCAG AA text, selection and
filled-action contrast floors. The Android build checks the
generated status table against its source too
(`scripts/generate-android-status-table.mjs --check`), so a status added to
`src/lib/status.ts` without `npm run android:status-table` fails the build
rather than shipping a vocabulary the phone has not caught up with.

One caller is exempt: `workCircuitOrbit` names statuses directly because it
says which orbit a node gets, not what the statuses are called or how they
look. A status outside those rules keeps the default orbit.

## Uplink

An Uplink shows one Agent Node as a conversation over its running terminal.
`hasUplink` (`Uplink.kt`) decides from the provider row. `NodeScreen` then draws
a bar with **Uplink**, **Details** and **Terminal**. Details is the ordinary node
page (rename, restart, changes, pull requests, reviews, Circuit run, close)
without its glance card, request and reply box, which the Uplink replaces.

- **Rules.** `Uplink.kt` mirrors `src/lib/uplink.ts`: what to ask for, how a
  read merges, when a sent prompt is on record, and the wording. Change both
  together; `UplinkTest` pins the Kotlin side against the canonical fixtures.
- **Reading.** `UplinkController` polls `GET /api/nodes/{id}/uplink` only while
  the Uplink is resumed, every 1.5s while the agent works and every 5s otherwise.
  A new lifecycle moment, or the app bar's Refresh, reads the whole window again.
- **Sending.** The controller belongs to the ViewModel, so a send finishes after
  the person leaves the screen. The prompt leaves the composer and shows as
  pending at once. A failure puts the text back with the desktop's sentence, and
  the same text goes out again under the same key (`operationKey`). The text
  being sent is stored too, so it returns to the draft if the app is killed first.
  The draft is the same `reply-<id>` slot the plain reply box uses.
- **Commands.** `/` or the **/** button lists `GET
  /api/nodes/{id}/uplink/commands`. A desktop without that route leaves the menu
  empty. A command the agent owns opens `TerminalPane(embedded = true)` under the
  feed; see [the terminal panel](uplink.md#the-terminal-panel).
- **Requests.** `SemanticTurnBand` above the composer answers a permission with
  the desktop's keys. Here a question's choices fill the composer, and a request
  Buildmesh cannot classify offers the terminal.
- **Stop** sends Esc.
- **Scrolling.** The feed follows the newest entry until the person scrolls up
  or opens steps that run past the end; **Jump to latest** resumes. **Load
  earlier** keeps the entry being read in place.

`UplinkControllerTest` covers polling, pending prompts and retry keys.
`UplinkScreenTest` drives the screen against MockWebServer on a device.

## Prompt library

`PromptsScreen` (`PromptScreens.kt`) is the desktop Prompts Probe as a step
inside the app. It opens from Capture's **Saved prompts** and from a mesh's
**More** sheet, and Back returns to whichever opened it. The routes, their
errors and the update an open desktop tab receives are described in
[mobile.md](mobile.md).

- **Built-ins are generated.** `scripts/generate-android-builtin-prompts.mjs`
  writes `BuiltInPrompts.kt` from `BUILT_IN_PROMPTS` in
  `src/lib/promptLibrary.ts`, without the desktop-only Mesh setup prompt. After
  editing a built-in, run `npm run android:builtin-prompts`; the Android build
  and `tests/unit/android-builtin-prompts.test.ts` reject a stale file.
- **Starting an agent** posts the prompt to `/api/nodes/create` through
  `startAgent`, which Capture shares. The view model keeps one operation key per
  prompt, mesh and launch until the desktop acknowledges it, for up to a day, so
  a retry after leaving the screen reuses the key. `startedNode` carries the
  result to whichever screen is showing. That route accepts 16,000 bytes, while the
  library accepts 64 KiB, so a longer prompt can be read, edited and copied on the
  phone but not started from it.
- **Saving** goes through `PromptEditorDialog`, also used by Capture's **Save as
  prompt**. The view model holds the outcome, so a failure appears in the dialog
  with the text even if the activity was recreated meanwhile. When a new
  prompt's save gets no clear answer, a retry of the same text first looks for it
  in the library, so it is not saved twice. A refusal or changed text posts again.
- **An older desktop** answers the write routes with its web page and status
  200. `promptWrite` reads that as "requires an updated desktop app".

`PromptLibraryTest` covers the wire bodies, limits and older desktops;
`PromptLibraryScreenTest` drives the screen against MockWebServer on a device.

## Mesh Channel on the phone

The conversation is the desktop's own room: one server-owned room per Mesh in
SQLite, read by `GET /api/meshes/{id}/room` and written by
`POST /api/meshes/{id}/room/messages`. The renderer reaches the same service
through `commands::mesh_room`, so both clients read and write one room and a
message either of them sends is in the other's conversation. The phone holds
the loaded room in memory and keeps its draft and read marker in preferences,
and message ids come from the desktop's service; the room keeps the newest 2,000
messages per Mesh (`the_room_keeps_its_newest_messages`) and a message posted
again under the same id replaces the one it supersedes
(`a_replacement_supersedes_the_stored_message`). The desktop's backend
recorder (`services/mesh_room_activity.rs`) writes node updates, questions,
pull requests and Circuit Runs into the room whether or not a desktop window
shows the chat, so the phone sees them without the desktop chat open.

- **Delivery.** A send answers 200 with `RoomSendOutcome`. A recipient the
  desktop could not deliver to is a `RoomSendFailure` inside that body rather
  than an HTTP error, so a partial fan-out keeps what was delivered. `nodeId`
  on a failure lets the phone put the same `@` tag back into its draft even
  when the node was renamed since.
- **Live updates.** A room change is broadcast as `mesh-room-updated` with the
  mesh id and a foregrounded phone re-reads the room; the renderer receives the
  message itself on `mesh-room-message`. Companion's task is broadcast as
  `companion-task-updated` carrying the whole snapshot, so the panel patches
  without a second read.
- **Companion parity.** `GET /api/companion` reads the active task, and
  `POST /api/companion/{id}/cancel` and `POST /api/companion/{id}/respond` call
  the same commands the desktop does (204, or 409 with the desktop's reason).
- **Issue links.** `GET /api/meshes/{id}/github-url` answers the repository's
  web URL or `null`, so `#123` becomes a link only for a GitHub origin.
- **Read state is shared.** Reading a Channel on the phone advances the
  desktop's cursor for it (`POST /api/relay/read`), and the **New** divider
  starts at the later of that cursor and the marker the phone keeps in its own
  preferences (`ChatDraftStore`, implemented by `BuildmeshViewModel` and scoped
  to the paired desktop). The local marker covers a desktop without the route.
- **The rules are ported, not re-derived.** `MeshRoom.kt` is a plain-Kotlin
  port of the desktop's pure chat rules: event inference, unread counting, view
  filtering and counts, the row model with its folding and dividers, the roster
  order and line, the recap and its ranges, mention trigger, filter, insert and
  resolve, file-path and issue-reference detection, and the block and inline
  text parser. `MeshChatScreen.kt` renders those rows and `MeshChatText.kt`
  maps the parsed text to Compose. The port is what keeps the two clients from
  drifting, and its JVM suites mirror the desktop's own cases. The desktop's
  choice between this Mesh's pull requests and the whole repository's is not
  ported: the phone's feed, merged count and recap always cover the whole
  repository.

- **The list follows its end.** `FollowLatest.kt`, shared with Relay, records
  whether the reader is at the end. Only scrolling clears that. Reading the
  list position after new rows arrive cannot tell a reader who scrolled up from
  one the new rows pushed off the end.
- **Touch targets.** Every chat control is at least 48dp in both directions at
  every text size, and the tabs, recap ranges and header controls wrap rather
  than leave the screen.

## Relay on the phone

Relay shows the desktop's cross-Mesh view from the same routes; the server
contract is in [Relay](relay.md). `RelayController` holds the state while the
app is in the foreground, not only while the screen is open, because the
navigation badge needs the rollup.

| File | Holds |
|---|---|
| `RelayWire.kt` | Reading the stream, rollup and cursors, and writing the request bodies |
| `RelayRouting.kt` | The composer grammar, commands and mention suggestions, ported from `relayRouting.ts` |
| `RelayText.kt` | Headlines, event filters, row grouping, verbs and action states, ported from `relayText.ts`, `relayStore.ts` and `ChatActionCard.tsx` |
| `RelayController.kt` | Sync, sending, Companion's task, filters and draft |
| `RelayScreen.kt`, `RelayRow.kt`, `RelayIcon.kt` | The Compose surface |

- **Sync.** The phone reads the stream from the start on foreground, on every
  feed connection, on Refresh and on `resync`, and replaces its rows when the
  page arrives. A deletion adds no row, so catching up by `seq` after a gap would
  miss it. While connected, `relay-updated` fetches rows after the last `seq`,
  and rollup changes are read at most once per 150 ms. A `latestSeq` lower than
  the phone's own also makes it read from the start. A read cursor the desktop did
  not accept is sent again on the next load.
- **Clocks.** Ages are measured from the rollup's `generatedAt` plus the time
  the phone has held it, so a wrong phone clock does not change them.
- **Differences from the desktop.** The Mesh filter and **Full messages** are in
  the view menu beside the filters. A Circuit Run opens the node it runs on,
  where its panel is, and is plain text when that node is gone.
  `/spawn` opens Capture on that Mesh and is refused when Capture already holds
  an unsent prompt. `/workspace`, and `/open @mesh`, open Agents. While the
  keyboard is open, the filters and cards are hidden so the timeline keeps room.
  Enter adds a line, and **Send** sends. A slash command keeps the filters, which
  the desktop clears. The phone does not follow a node or Mesh
  that Companion opens on the desktop, shows no message when a Companion task
  ends (the answer is a timeline row), and shows strikethrough as typed.
- **Older desktops.** A desktop without the routes answers `not found`, and
  Relay asks for a desktop update; nothing else in the app is affected.

## Background agent notices

An agent can stop and wait: it asks a question, or it asks for permission to
run a command. The desktop records that state on the node (`awaiting_input`)
and publishes it on `/ws/events`. The phone can be told about it while the app
is in the background, through a foreground service the user turns on
themselves.

**The switch.** Settings has a "Background notifications" toggle.
It is off until the user turns it on. Turning it on asks for the notification
permission on Android 13 and later; if the permission is refused the switch
stays off and says why. Turning it off stops the service and clears the
notices it posted.

**What the phone does.** The service (`AgentWatchService`) holds the desktop's
event feed open. When a node's status becomes `awaiting_input`, the phone
posts one notice for that node, naming it and saying whether it needs an
answer or needs permission, and the notice opens that node. The notice is
cleared as soon as the node's state is resolved — including when the answer is
given on the desktop, which is the case that matters: the user is not
required to answer on the phone that was told.

**The watch follows the desktop.** A notice lives as long as the watch does and
the node still needs a person, so forgetting the desktop stops the watch and
takes its notices with it — the watch had a desktop to listen to, and now it
does not. Its own "Watching for agents" notification goes with it, so the
phone does not keep claiming to listen to a desktop it is not paired with. The
user's preference survives, so pairing again starts the watch again.

**One feed, one socket.** The dashboard and the watch service read the same
feed (`EventFeed`), which owns one WebSocket and one reconnect timer for the
whole process. Two sockets would double the desktop's subscriber count, the
phone's idle traffic and the ticket mint rate. The feed delivers on its own
worker threads, so each owner takes its callbacks on its own thread: the
dashboard on its main thread, where the refresher is documented to live, and
the watch service on a worker, where it reads the desktop.

**The delivery bound.** Under one second from the desktop's lifecycle event to
the notice on the phone while the socket is connected: the event crosses the
LAN or VPN on the open socket, and the first notice for a node the phone has
not seen also reads that node's name from `/api/nodes`. If the socket was
down, the notice arrives after the reconnect instead — the socket backs off
1, 2, 4, 8 and 16 seconds, so the bound becomes 16 seconds after the last
failed attempt.

**The cost.** The watch replaces the foreground dashboard's five-second
snapshot poll rather than adding to it. Its own idle traffic is one WebSocket
keepalive ping per 20-second interval (`pingInterval(20, TimeUnit.SECONDS)` in
`Connection.kt`): about 4,320 pings a day at that interval, each a single
small control frame, so the day's traffic is protocol overhead rather than
payload, and the desktop sends no frames of its own while the nodes are idle.
The phone also shows a persistent "Watching for agents" notification while the
watch is on, because a foreground service has to say what it is doing. The
on-device battery figure still needs the physical-device acceptance run; it is
not claimed here.

**What it is not.** The notice states the desktop's state, not a promise that
the answer has to be given on this phone. The Circuit "Needs approval" gate is
a separate person-needed state and is not covered here. A revoked device stops
the feed rather than reconnecting forever; pairing again is the only way back.

The decision is recorded in
[ADR 0045](../adr/0045-android-background-agent-notices.md).

## Verification

JVM tests exercise actual OkHttp requests against MockWebServer: pairing and
cookie restoration, revocation, a refused request that must not read as one,
a refused socket upgrade that mints a fresh ticket, redirect rejection,
target-bound tickets and
bounded rate-limit retry, literal input payloads, partial resume, certificate
pins and hostname verification, invitation validation and Unicode reply limits.
They are client transport evidence, not proof of the Rust server.
Controlled coroutine tests also cover slow polling, event invalidation and
late cleanup after a background/foreground transition.
The background watch adds two JVM suites: one that reads the feed's event
vocabulary (which lifecycle kind means a node needs a person, how a node row
reaches the same conclusion, and that each node owns its own notification id),
and one that drives the feed against MockWebServer to prove two owners share a
single socket, that the socket closes with its last owner, and that a revoked
device stops the feed instead of minting tickets forever.
`TerminalKeyInputTest` covers the key-to-bytes mapping, cursor-key mode,
held-back words and the Compose paste.
The terminal's quick-key row has its own suite: the approval keys are not
duplicated there, Shift then Left and Shift then Tab send the harness chords,
Ctrl then J sends a newline, a modifier applies once, and the approval
sequences the band sends are the desktop's `y\r` / `n\r`.
The Mesh Channel rules have their own JVM suites (`MeshRoomTest`, `MeshRoomRowsTest`,
`MeshRoomDigestTest`, `MeshRoomMentionsTest`, `MeshRoomTextTest`) that read the
room, send-outcome, Companion and GitHub-URL fixtures, and the chat screen has
an instrumentation suite that drives a fake backend. Relay's JVM suites
(`RelayRoutingTest`, `RelayTextTest`, `RelayWireTest`, `RelayControllerTest`)
mirror the desktop's `relay-routing`, `relay-desk` and `relay-store` cases, and
`RelayScreenTest` drives the screen with a fake backend on a device.
`DisplayPreferencesTest`,
`JumpSearchTest` and `PromptLibraryTest` cover the display range and system
appearance rules, the Jump index across meshes/issues/PRs/agents, and the saved
prompt route's wire fixture. `ThemeBrandingTest` writes and reloads the
display preferences, renders both the dark and light schemes, and checks their
Material containers, rendered navigation pixels, system-bar appearance, scaled
`LocalDensity` and `LocalReducedMotion` in composition.

```powershell
android\gradlew.bat -p android connectedDebugAndroidTest
```

On a connected device/emulator the instrumentation suite checks native pairing
controls, dashboard filtering/navigation and Android Keystore persistence and
forgetting, Main-thread network discipline, cancelled mutation callbacks,
snapshot ownership, diff retry and the real bundled WebView's snapshot/binary
rendering, visible pixels in the native window, viewport geometry, resize and
input, including replayed queries that must not become keystrokes. Input
starts with a tap on the terminal and drives the keyboard connection the
surface hands a soft keyboard (not a real keyboard app), then the Compose
sheet and the quick keys. Shift then Tab sends the mode chord, Ctrl then J
sends a newline, and the arrows follow the agent's cursor-key mode. A
link tap does not raise the keyboard.
The semantic-turn band above the terminal is covered on the device too: it
shows a permission request's own words and the desktop's `Allow (Y)` /
`Reject (N)` pair above the terminal surface, posts `y\r` to the desktop,
hands the pair back when the desktop refuses that reply and retires it once
the desktop accepted it.
`LargeTextLayoutTest` measures the phone layouts at 360dp and 390dp with 100%
and 150% text: the summary strip, stale line, terminal band, suggested answers
and every chat target. Node controls are measured in a 220dp pane, where they
have to wrap.
`WindowTextSizeTest` changes the text size while a sheet, a dialog or a menu is
open and expects its text to follow.
Native form tests also exercise capture, replies, issue launch, archive partial
failure and PR authentication through real OkHttp requests to MockWebServer.
Session lifecycle tests read the encrypted store back in each case: a 403 from a
data route keeps it, a 401 from a data route and a 401 or 403 from the restore
clear it, and an unreachable desktop keeps it.
These assert literal payloads, retained drafts after failures, and acknowledged
success. They do not create a real GitHub pull request.

Their mocked responses are the canonical mobile-route fixtures, serialised from
the Rust wire types the routes send and committed under
`android/app/src/test/resources/mobile-wire/`. A fixture written in the client's
own assumed shape keeps passing after the desktop changes: the issues-feed
change crashed the Issues screen while the old bare-array fixture still passed.
Reading the derived fixture closes that hole — see
[Mobile-route fixtures](#mobile-route-fixtures) below.

### Mobile-route fixtures

The Android client reads untyped JSON, so a body written by hand in the client's
own assumed shape keeps passing after the desktop changes its shape. The
canonical mobile-route fixtures close that hole (issue #2318).

- **Source of truth:** `src-tauri/src/http/mobile_wire.rs` builds one canonical
  sample of each mobile-route body the phone reads and sends — the feeds, the
  Spawn Menu, the node and outcome bodies, the lookups, the launch requests,
  the room messages, the room send request and outcome, the Companion task and
  respond request, and the mesh GitHub URL — **from the Rust wire type the route actually sends**, and writes
  it as `android/app/src/test/resources/mobile-wire/<name>.json`. The merge
  route's single-`url` request and its response, and the import-and-resume 207
  body, stay outside the set: they are one-field bodies the phone does not
  parse. The circuit routes are covered by the Kotlin generator
  (`scripts/generate-android-circuit-wire.mjs`) instead.
- **Gate:** `committed_mobile_wire_fixtures_match_the_rust_wire_types` compares
  each committed fixture against a fresh serialisation of the Rust type and
  fails when they differ. A wire change that was not regenerated fails
  `cargo test` rather than passing quietly.
  `the_fixture_directory_holds_only_derived_fixtures` fails when the directory
  holds a file no Rust type produces, so a fixture left behind by a rename
  fails the suite too instead of riding along with a passing comparison.
- **Consumers:** the JVM tests read the fixtures off the classpath
  (`src/test/java/dev/buildmesh/remote/MobileWireFixtures.kt`); the
  instrumentation dispatcher reads the same files from the test APK's assets
  (`src/androidTest/java/dev/buildmesh/remote/MobileWireFixtures.kt`). Gradle
  points the `androidTest` assets at `src/test/resources`, so both suites read
  one committed copy.
- **Regenerating after an intentional wire change:** run
  `cargo test --lib http::mobile_wire -- --ignored` in `src-tauri/`.
- **Adding a route:** give the body a named Rust type — an anonymous
  `serde_json::json!` literal carries no type for a fixture to be derived
  from, so a rename inside it would go unnoticed — add the sample to
  `mobile_wire.rs`, and read the new fixture from the test that needs it.

With the fixture in place, renaming a field in a Rust mobile-route response
makes the Rust gate fail and then makes the Android test fail against the
client that has not caught up, with no hand-edited Android fixture anywhere.

For actual desktop acceptance, start the dev profile with the test bridge
(`scripts\run-dev.ps1 -TestBridge -Detach`), connect an Android device through
adb, and run from the repository root:

```powershell
node scripts/check-android-live.mjs --device YOUR_ADB_SERIAL --origin https://YOUR_LAN_IP:2992
```

The optional `--bridge` and `--http` origins default to the dev profile's
loopback ports 2991 and 2992; they must be loopback HTTP origins. `--origin`
must be the desktop HTTPS address reachable directly from the phone. This test
does not use an HTTP fallback or TLS relay. `--agent-provider` names the harness
for the room fixture's Agent Node and defaults to `claude`. Avoid concurrent
device pairing while it runs, so the new QA device can be identified
unambiguously.

The runner switches LAN exposure on through the bridge when the profile has it
off, refuses to continue unless the desktop is serving `--origin` on a TLS LAN
listener, and restores the previous setting during cleanup.

The runner builds an isolated `live` variant (`dev.buildmesh.remote.live`),
creates a disposable Git repository and mesh, and supplies a single-use
invitation through stdin to private app storage. It refuses to overwrite an
existing live QA installation. The headless `LiveDesktopTest` requires that
fixture and fails when it is missing; it is excluded from the default debug
instrumentation source set. The chat step needs a visible activity, so the
runner wakes the screen, keeps it on for the run and restores the previous
setting during cleanup. The live variant's own manifest
(`android/app/src/live/AndroidManifest.xml`) adds `showWhenLocked` and
`turnScreenOn` to the instrumentation activity, so the chat step also runs on a
phone whose secure lock screen is still up; the shipped variants do not carry
that manifest. The room steps need an Agent Node because the desktop
refuses room delivery to a terminal node, so the fixture starts one with
`--agent-provider` next to the terminal node the socket and Git steps use.
The desktop's own post is retried while the desktop answers with a per-recipient
`RoomSendFailure` — a refused delivery records nothing in the room — and a run
whose send is never accepted fails with the desktop's reason rather than the
phone's timeout; a failure with no desktop reason reports whether the room
holds the message, which separates a refused delivery from a missed event.

The live test verifies fingerprint-based pairing, encrypted session restore,
20 batches of three concurrent HTTPS reads, native task creation, ViewModel
pause/resume, production terminal WebSocket input/output/resize/reconnect,
real Git status/diff, the shared mesh room (the phone's own send reaches the
Agent Node and the room, and a message the desktop posts through the bridge
appears in the phone's open chat without a poll), and revocation clearing the
phone's credential. It checks
command output in the desktop PTY; visible terminal rendering is covered by the
separate default device suite. The runner revokes its controller and any
confirmed QA device, stops its fixture nodes, deletes its own mesh and uninstalls
both QA packages. Cleanup failures are reported as failures. Logs and the
disposable Git fixture remain in ignored `.tmp/android-live/`; credentials are
never written to host files or command arguments.

`scripts/check-android.mjs` builds both debug and live instrumentation and
requires executed, passing JVM tests. CI compiles the live suite; running it
still requires the reachable desktop and selected device above.

Build prerequisites follow the [Android Gradle Plugin 8.10 compatibility
table](https://developer.android.com/build/releases/agp-8-10-0-release-notes).
The Compose compiler uses the [Kotlin Compose compiler
plugin](https://developer.android.com/develop/ui/compose/setup-compose-dependencies-and-compiler).
