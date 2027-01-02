# Buildmesh user guide

This guide covers the normal desktop workflow. Buildmesh runs the agent
programs you install; it does not install, authenticate, or upgrade those
programs for you.

## Table of contents

- [The mental model](#the-mental-model)
- [Install and authenticate a harness](#install-and-authenticate-a-harness)
  - [Add a custom API provider](#add-a-custom-api-provider)
  - [Reorder the Accounts list](#reorder-the-accounts-list)
- [Your first session](#your-first-session)
- [Try something in a temporary mesh](#try-something-in-a-temporary-mesh)
- [Contribute to a repository with a temporary clone](#contribute-to-a-repository-with-a-temporary-clone)
- [Resize panes with the keyboard](#resize-panes-with-the-keyboard)
- [Open tools from the title bar](#open-tools-from-the-title-bar)
- [Coordinate agents with Companion](#coordinate-agents-with-companion)
- [Relay](#relay)
- [See which scope you are looking at](#see-which-scope-you-are-looking-at)
- [Find agents that need attention](#find-agents-that-need-attention)
- [Configure Autopilot Circuits](#configure-autopilot-circuits)
- [Read a node's status mark](#read-a-nodes-status-mark)
- [Talk to an agent in its Uplink](#talk-to-an-agent-in-its-uplink)
- [Understand a circuit checkpoint](#understand-a-circuit-checkpoint)
- [Group nodes into tabs](#group-nodes-into-tabs)
  - [Groups in the sidebar](#groups-in-the-sidebar)
- [Find open work in the sidebar](#find-open-work-in-the-sidebar)
- [Paste into a terminal](#paste-into-a-terminal)
- [Hand work over to another node](#hand-work-over-to-another-node)
- [Harnesses and capabilities](#harnesses-and-capabilities)
- [Attention hooks Buildmesh installs on disk](#attention-hooks-buildmesh-installs-on-disk)
  - [What the hook does](#what-the-hook-does)
  - [What happens to your existing configuration](#what-happens-to-your-existing-configuration)
  - [Before you commit](#before-you-commit)
  - [Removing a hook](#removing-a-hook)
- [Worktrees, branches, and review](#worktrees-branches-and-review)
- [Project Settings and Repository](#project-settings-and-repository)
- [Reuse prompts when spawning agents](#reuse-prompts-when-spawning-agents)
- [Launch Configurations](#launch-configurations)
- [Use more than one Codex login](#use-more-than-one-codex-login)
- [Use more than one MiniMax Code login](#use-more-than-one-minimax-code-login)
- [Settings that matter](#settings-that-matter)
- [Get help and report a problem](#get-help-and-report-a-problem)
- [See how many more agents your machine can run](#see-how-many-more-agents-your-machine-can-run)
- [Diagnose a slow hub](#diagnose-a-slow-hub)
- [When Buildmesh cannot read your settings](#when-buildmesh-cannot-read-your-settings)
- [Harness permission modes](#harness-permission-modes)
- [Claude Code display mode](#claude-code-display-mode)
- [Build and Run](#build-and-run)
- [Keep agent windows off your screen](#keep-agent-windows-off-your-screen)
- [Open web pages in Buildmesh](#open-web-pages-in-buildmesh)
- [Remote access](#remote-access)
  - [Using Buildmesh on your phone](#using-buildmesh-on-your-phone)
- [Data, backup, and restore](#data-backup-and-restore)
  - [Check your stored state](#check-your-stored-state)
  - [Back up](#back-up)
  - [Restore](#restore)
  - [Uninstall](#uninstall)

## The mental model

- A **Mesh** is a repository workspace and its shared configuration.
- An **Agent Node** is one durable agent process, normally isolated in its own
  Git worktree and branch.
- An **Agent Harness** is the executable interaction surface, such as Claude
  Code, Codex, OpenCode, or Terminal.
- A **Model Provider** supplies credentials and model routing for compatible
  harnesses. A provider and a harness are not interchangeable.
- A **Worktree** is the directory Buildmesh creates for a node. The node's
  changes stay separate from the Mesh's parent checkout until you review and
  integrate them.

## Install and authenticate a harness

Buildmesh detects the executable you install; it does not install third-party
CLIs or provision their accounts. Install each CLI using its vendor's current
instructions and sign in in the same runtime where it will run. While no agent
CLI is found, Buildmesh looks again when its window gets the focus and when you
press **Check again**. Restart it after installing another one.

| Credential path | Applies to | Where to configure it |
|---|---|---|
| Harness-owned login or API key | Claude Code, Codex, Antigravity, OpenCode, Cursor, Grok Code, Kimi Code, MiniMax Code, DeepSeek Harness, Command Code, Freebuff, Meta Muse, Perch, Devin, and Claude Cloud (your Claude Code sign-in) | The selected CLI's own login/configuration flow |
| Buildmesh provider account | Anthropic, MiniMax, and Kimi usage/quota integrations | **Settings → Providers** |
| Custom compatible endpoint | OpenAI Responses or Anthropic Messages APIs | **Settings → Providers → Add provider → Other / custom** |

The two columns are independent: a detected harness can run with its own
login, while a compatible provider profile can supply routing or usage data.
On Windows, the spawn menu offers Windows-capable harnesses only from a native
installation; a WSL-only installation is not substituted when that native CLI
is absent. A WSL entry is offered only for a harness without Windows support.
Saved WSL recipes for Windows-capable harnesses remain stored but do not appear
in spawn menus. Configure credentials in the runtime you use.

A provider that isn't signed in right now keeps showing its last known usage for
up to seven days, marked **Last known value · …** on the Usage tab — so a fresh
start does not blank the meters you were watching. If nothing has been recorded
yet, its meter stays hidden.

Hover any part of a percentage meter on the **Usage** tab, or focus it with
<kbd>Tab</kbd>, to see how fast you are using it: the change since an earlier
reading, the average for the window, and whether it is likely to run out before
the reset. Buildmesh reads usage only when you open the tab, press **Refresh**
or check from your phone, so the recent rate covers the gap between those
readings and is labelled with it (for example **Last 47m**). To measure your
current rate, refresh, wait at least five minutes and refresh again. Weekly and
monthly forecasts use a rate over six hours or more, or the window average.

Some providers charge more at certain times of day. On their meters, the
**Usage** tab shows the current rate and how long it lasts: **Peak · 2h** or
**Off-peak · 5h**. Hover the row for the local time it changes and the provider's
terms. MiniMax has separate rows for its own models and DeepSeek Flash, because
they keep different hours. When every rate on a meter is at peak, the whole meter
turns amber: use that provider sparingly if the work can wait. MiniMax's off-peak
rate applies in MiniMax Code only.

On the **Usage** tab, the external-link icon beside the provider name opens the
provider's usage page in your system browser — hover it to see which page it
opens. The link
also works beside a last known reading or a fetch error, so you can check the
current figures directly. Where no direct dashboard is available, it opens the
provider's account console, quota documentation, or subscription settings instead.
Custom providers and externally managed billing omit the link. The browser uses
its own login; choose the same account or workspace as the meter.

Freebuff shows **Usage not tracked**. Freebuff allows its servers to be used
only from its own apps, so Buildmesh does not read your daily allowance; check
it in Freebuff or on [freebuff.com](https://freebuff.com).

Development builds made after v1.8.0 could copy your Freebuff login and device
key into a `freebuff-settings` folder inside Buildmesh's data folder (**Settings
→ Data & Diagnostics → Open data folder**). If that folder exists, Buildmesh no
longer reads it, and deleting it does not affect Freebuff, which keeps its own
login in its own folder. It also holds the chats of nodes that had a model
override; deleting it discards those chats.

Each meter shows how long until it resets in a clock chip beside its percentage,
such as **3h 12m**; hover the chip for the local reset date and time. The
countdown updates while the tab is open and disappears once the reset time
passes, until the next refresh brings the new period. Each bar also has a
vertical tick marking how far through the period you are; it is hidden when
the meter's period or reset time is unknown.

OpenCode Go usage follows your OpenCode login automatically. Connect
**OpenCode Console** and select the workspace with your Go subscription.
The Usage tab shows the 5-hour, weekly, and monthly quotas, each with its reset
countdown. A separate Buildmesh Console sign-in is not required. If a
native session expires, open OpenCode to renew it, then refresh usage. An expired
API key must be replaced in OpenCode; signing in again does not renew that key.

### Add a custom API provider

1. Open **Settings → Providers → Add provider → Other / custom**.
2. Enter a name and API key, then choose **OpenAI Responses — Codex** or
   **Anthropic Messages — Claude Code**.
3. Enter the provider's API **base URL** and exact **Model ID**. For example,
   an OpenAI base might end in `/v1`; leave off `/responses`, `/messages`, and
   `/chat/completions`. Hosted endpoints require HTTPS. Local servers can use
   HTTP on `localhost` or a loopback IP address.
4. Click **Add provider**. Buildmesh saves the credential, provider route and
   named Launch Configuration together. Select the configuration from the
   corresponding harness's spawn submenu. Install the harness first if it is
   not available.

Codex requires Responses with streaming and tool calls; an API advertised as
“OpenAI-compatible” may offer only Chat Completions. Claude Code requires
Anthropic Messages with streaming and tool calls. Buildmesh does not translate
between these APIs. Codex routes receive a background verification check;
failure is a warning you can inspect in **Launch Configurations → Advanced
Provider Routes**, where endpoint and model mappings can also be edited.
Claude routes initially use your chosen model for every tier, including
background tasks; edit the tier mappings there to use different models.

Choose **Credentials only — configure later** to save just the account and key.
You can attach the account to another harness later and reuse the credential.

### Reorder the Accounts list

The provider cards in **Settings → Providers** can be reordered. Drag a card by
the handle on its left, or focus that handle and use the arrow keys (Space picks
it up, Space drops it). The order is saved and is the order the **Usage** tab in
the side panel lists its meters in.

The default order is the built-in catalogue order, with accounts you add listed
after the built-in ones. To go back to it, delete the `provider_account_order`
list from `preferences.json`. A provider you remove keeps its slot, so it comes
back in the same place if you add it again.

## Your first session

Choose **New mesh** in the empty workspace to add your first repository.
The sidebar appears after the first Mesh; add subsequent repositories there.
An empty repository offers **Spawn agent**. When no agent CLI is found, it lists
Claude Code, Codex, Antigravity and OpenCode instead, each with its install
command and sign-in step. Install one, then press **Check again** or come back to
the window.
**Start Terminal** works without agent credentials or completed runtime checks,
using the repository's worktree setting. Harness check failures show a retry
action beside these controls. Detection confirms an installation; sign in using
the CLI in that runtime before launching an agent.

Settings rows show a name and control. Use the adjacent information button for
details. Press **?** outside a terminal or text field for keyboard shortcuts.
Shortcuts apply only while the Buildmesh window is active, so the same keys
keep working normally in other applications.

1. Install Buildmesh from the [latest release](https://github.com/alondero/buildmesh/releases/latest),
   or follow the [source-build instructions](../README.md#build-from-source).
   For a macOS download, follow the [early-access installation and Gatekeeper
   steps](../README.md#install-buildmesh) first.
2. Install at least one supported agent CLI on the runtime where it will run.
   Native Windows and WSL installations are detected separately, but the spawn
   menu offers WSL only for harnesses without native Windows support. Sign in
   to that CLI or configure its API key according to the CLI's own documentation.
3. Create or open a Mesh for the repository you want to work on. **Open folder**
   points at a repository already on disk; **Clone from GitHub** takes an
   `owner/repo` or github.com URL, clones it into a new subfolder under a parent
   folder you pick, and creates the Mesh from the clone in one step. Confirm that
   Git can read the repository and that the base ref is the one you expect.

   The dialog explains what a Mesh is and where agents write before it asks for
   a repository: in a Git repository each agent gets its own isolated worktree,
   and without one agents work directly in the folder you pick. **Project
   settings** are offered at the same moment — **Isolated worktrees**, an
   **Advanced worktree options** disclosure for the starting point and worktree
   mode, and the **Default provider** new agents start with. Each of these is the
   same setting Project Settings owns, so it can be changed later in the same
   place. **Run the setup agent when the mesh is ready** starts an agent that
   [sets up the Mesh](#let-an-agent-set-up-a-mesh); it is ticked for a Git
   repository and for a clone, and names the agent it will use. A folder
   with no Git repository behind it is still a usable Mesh: **Isolated
   worktrees** is offered only for a folder that can cut them, so it starts off
   and agents work in that folder itself.

   The New mesh dialog opens with keyboard focus on **Choose folder…**, the step
   it cannot continue without, so you can pick a folder and submit without
   reaching for the mouse. If creating the Mesh fails, the dialog shows the
   reason next to the folder you picked and offers the way forward: **Retry**
   for a failure that may pass on its own, **Choose another folder…** for a
   folder that is missing or that Buildmesh is not allowed to use, and both
   when the reason does not match a known cause. Your folder and colour stay
   on screen, and the full diagnostic detail is one **Details** click away,
   with a **Copy details** button for a bug report. You do not need to open
   the logs to find out what went wrong.
   While a clone runs, the dialog's dismissal button reads **Hide progress**
   rather than **Cancel**: Buildmesh cannot stop a clone that has already
   started, so closing the dialog only hides its progress. A compact entry in
   the notification area (bottom right) tracks every clone while it runs and
   stays after it finishes. It names the repository and where the clone is
   going, and while the clone runs it also shows how long it has been
   running. A finished clone offers **Open mesh** in the entry itself; open
   the entry for the full progress, and after a failure **Retry** with the
   same repository and destination. Submitting the same clone again while it
   is running joins the clone in progress instead of starting a second one.
4. Use the provider control in the sidebar to choose a harness, then create an
   Agent Node. `Ctrl+T` (`Cmd+T` on macOS) starts one in the Mesh you are
   looking at. With no Meshes, it opens the **New mesh** dialog instead.
5. Give the node a focused task. Watch the terminal and the node status; an
   attention badge means the harness reported that it needs input, but the
   terminal remains the authoritative place to inspect the conversation.
6. Review the result in the File Tree or Changed Files panel. Run the Mesh's
   configured Build and Run commands when appropriate, then commit or create a
   pull request only after reviewing the worktree.

Changed files open the in-app diff from either list. Unchanged files in the
File Tree open in your configured editor. If a diff cannot load, an error
appears and the file is not presented as successfully reviewed.

In the lists of changed files, `?` marks a file git does not track yet; once
you stage it, the mark is `A`. A binary file or a symlink says `binary` or
`symlink` where other files show their line counts, and the diff of a symlink
shows the path it points to. Outside a merge conflict, the diff of a submodule
shows its old and new commit as `Subproject commit` lines, and the new one ends
in `-dirty` if the submodule has uncommitted changes. **Stage File** and
**Revert File** above a diff act on that file, and a message confirms when it is
done. In a diff `vs HEAD`, and for a node without a worktree of its own, Revert
puts the file back as it is in the last commit, or deletes a file that commit
does not have. Reverting a file that is in a merge conflict ends the
conflict of that file and leaves the conflicts of other files open. If
`git diff HEAD` shows the file as renamed, Stage also stages the removal of the
old file, and Revert deletes the new file and brings the old one back. If Revert
cannot bring the old file back, for example because something else now sits at
the old path, it stops with an error and keeps the new file.

In the changes of an agent with its own worktree (`vs base`), Revert goes back to
the state from which the agent branched, also for what it has committed:
**Revert hunk** above a hunk takes out those lines, and **Revert File** the whole
file. Commits and staged changes stay as they are, so the revert of a committed
change is a new uncommitted edit. New, deleted, renamed and binary files, links
and files too large to show go back as a whole only. If the file has changed
since the diff was drawn, nothing is written and the diff reloads. The line above
the diff then has **Undo**, which puts the removed content back unless the file
has changed again, and **Tell the agent**, which writes a note to the agent into
Relay for you to edit and send. Only the last revert of a node can be undone, and
closing Buildmesh ends that too. While the agent is in the middle of a turn, all
of this waits. Files that Git writes through a filter, such as Git LFS, are
refused.

Revert does not act on a checked-out submodule or on another Git repository
inside this one: it stops with an error and changes nothing. Use Git in a
terminal for those.

To tell an agent what to change, comment on lines of its changes (`vs base`).
Click a line number, Shift+click another one for a range, write, and select
**Save draft**. With the keyboard, Tab reaches the line numbers of a hunk, the
arrow keys move, Shift+arrow extends the range and Enter opens the comment. A
range that starts on a removed line is about the old version, any other one about
the new version. Binary files and submodules take no comments, and a file that
was too large to show takes none on its removed lines.

**Send review…**, above the diff and in Agent Changes, lists the drafts of all
files and sends them to the agent as one prompt, with a note if you add one. While
the agent works, or waits for a permission or an answer, **Send when it is next
ready** sends them later; closing Buildmesh ends that wait. Until the prompt is
submitted, the comments stay drafts. A plain terminal and Freebuff take no comments.

A comment follows its code when lines move. If the code it quotes was changed, or
appears more than once and its surroundings changed too, the comment says "changed
since this comment" and stands above the diff with the quoted lines. After the
agent's turn, a sent comment whose code is still the same says "lines unchanged".
Then **Resolve** it, or **Reply**, which starts a new draft. Comments stay on this
computer and go when the node is deleted.

A long list of changed files loads a window of rows at a time. The line under
the list says how many of the changed files are on screen, and scrolling or the
arrow keys reach the rest.

To find a file, type part of its name or folder in **Filter by path…**, above
Agent Changes, above the files of a pull request, and under **Show files** in an
open diff. **Previous** and **Next** in the diff move to the file before and
after it. While a filter is set they move between the matching files only, and
the position beside them says so. The open file stays open when you change or
clear the filter.

To find text in the open diff, press `Ctrl+F` (`⌘F` on macOS) or **Find**. Enter
and Shift+Enter move between the matches, and Escape closes the search. It
covers the open file only.

To keep your place in a long review, select **Mark reviewed** above an open
diff. Agent Changes, the files of a pull request and **Show files** then show
how many files are reviewed, and **Remaining only** hides the reviewed ones.
When a marked file changes, it asks for another review; staging or committing it
does not. The marks stay on this computer: they approve nothing, and neither the
agent nor GitHub sees them.

Agent Changes and the phone's Changes view order a Node Change Set by review
weight: source first, then tests, then generated files, lockfiles and
snapshots collapsed with the reason shown. The header separates files and
lines needing reading from mechanical changes. When the reading load is large,
the view offers **Ask agent to split** to send the agent a prompt to split the
change set into smaller pieces.

### Check overlapping and stale work before landing

Open **Mesh Overlaps** in the inspector to see where active agents in the
selected Mesh are likely to collide before you merge or rebase them.

- **Overlapping files** lists each file that appears in the Node Change Set of
  more than one active agent, with the agents that touched it.
- **Agent status** says whether each agent's merge-base is behind the Mesh's
  current Base Ref (a stale base, with the number of commits behind), and
  whether its branch and uncommitted changes would conflict with that Base Ref.
- **Pair conflicts** offers **Check conflict** for each overlapping pair. It
  runs an in-memory merge of the two branches and their uncommitted or
  untracked changes, and reports any conflicting files without writing to
  either worktree or index.
- A small `!` marker appears on the sidebar row of an agent whose work is
  ready to land (**Ready** or **PR opened**) and conflicts with the Base Ref.
  Overlaps and stale bases are listed here and are not marked on the row.

Each agent's changed-file list stops at the first 1,000 files in review order.
When an agent has more, the view says so and notes that overlaps may be
incomplete. If the Mesh's Base Ref cannot be resolved, stale-base and
base-conflict checks are unavailable rather than reported as clear.

Closing an active node that runs in the repository root asks for confirmation.
**Cancel** keeps the session and any scheduled prompt; **Close session** stops
its process and removes the node while preserving repository files. Worktree
nodes retain their separate confirmation for uncommitted or unpushed work.

When you close the active node, the next card in the grid becomes active, or the
previous one if there is no next card. In a group, the next or previous tab of
the same card comes first. In Single, when the closed card is not in the grid
behind it or was its only card, the node that Single shows next becomes active.
While the Mesh Channel is open, nothing becomes active. The new node's terminal
takes the keyboard, unless you have moved to a text field, a dialog or another
control in the meantime.

The first successful loop is: **install → configure → spawn → inspect → verify
→ integrate**. If a step does not behave as described, start with
[Troubleshooting](troubleshooting.md).

## Try something in a temporary mesh

Use a temporary mesh when you want to try an idea without choosing a folder or
setting up a repository first. Choose **Temporary** beside **New mesh** in the
sidebar, **New temporary mesh** in the command bar, or **Try something in a
temporary mesh** in an empty workspace.

One click creates an empty folder, adds it as a mesh, and starts your default
agent there. The folder is a new Git repository with no commits, so the agent's
files show up as changes. To use another agent, open the spawn menu on the mesh
row. If the first agent cannot be created, Buildmesh removes the mesh and the
folder again.

Temporary meshes have an italic name in the sidebar. They stay until you end
them, including after a restart:

- **Discard**: select the mesh and choose the bin icon, or right-click it and
  choose **Discard temporary mesh**. After you confirm, Buildmesh stops its
  agents and deletes the folder and everything in it. There is no undo. If
  another program is using the folder, the mesh stays in the sidebar so you can
  close that program and try again.
- **Keep**: right-click the mesh and choose **Keep this mesh**. It becomes a
  regular mesh, and deleting it later leaves its files on disk. The folder does
  not move.

The folders are in `buildmesh-temporary` in your home folder. Worktrees are off
in a temporary mesh, so several agents in one share the same files. Closing an
agent does not discard the mesh. You can discard or keep a temporary mesh only
in the desktop app.

## Contribute to a repository with a temporary clone

Use a temporary clone for a one-off change to a repository that you do not want
to keep as a mesh.

1. Choose **New mesh**, then **Clone from GitHub**, and select **Temporary
   clone**. **Clone a repository temporarily** in the command bar opens the same
   form.
2. Enter the repository as `owner/repo` or a github.com URL and choose **Clone
   mesh**. Buildmesh clones it into `buildmesh-temporary` in your home folder and
   starts your default agent on the repository's default branch.
3. Have the agent make the change, push it and open a pull request. If you cannot
   push to the repository, ask the agent to fork it first, for example with
   `gh repo fork --remote`.
4. Close the agent. When it was the last one in the clone, Buildmesh deletes the
   mesh and the folder.

Buildmesh asks before it deletes the clone if the agent is still working, or if
there are uncommitted changes, stashes or commits that are not on a remote. An
open web page card in the clone counts as an agent, so close it too. You can cancel, choose **Close agent, keep clone**, or choose **Delete clone**. Files
that Git ignores, such as build output or a local `.env`, are deleted without a
prompt.

To keep the clone for good, right-click it and choose **Keep this mesh**. Closing
an agent from your phone does not delete the clone.

## Resize panes with the keyboard

The dividers between panes — the sidebar's right edge, the Probe panel's
left edge, and the agent grid's column and row dividers — are controls you
can reach with `Tab`. A screen reader announces what each one resizes,
which way it moves, the size it is at now, and the smallest and largest
size it may take. The divider shows a cyan ring while it holds focus, so
you can see where you are.

| Key | What it does |
|---|---|
| `←` `→` | Resize by 8 pixels |
| `Shift` + `←` `→` | Resize by 32 pixels |
| `Page Up` / `Page Down` | Resize by 80 pixels |
| `Home` | Make the pane as wide as it may be |
| `End` | Make the pane as narrow as it may be |

The arrow that widens a pane is the one that moves the divider towards
the far edge of that pane. The sidebar's divider is on its right edge, so
`→` widens the sidebar. The Probe panel's divider is on its left edge, so
`←` widens the Probe panel. In the agent grid, `→` widens the terminal to
the left of a column divider, and `↓` widens the row above a row divider.

A grid pane does not shrink below 300px — the size a terminal needs — and
the sidebar and the Probe panel keep their own minimum widths, so no pane
is pushed out of sight by the keyboard. The sidebar keeps its width
between launches, and the agent grid remembers the layout you set for the
rest of the session. Terminals re-fit when the resize finishes, so their
content stays where it was.

You can still drag a divider with the mouse, and the two ways work
together: resize with the keyboard first and the drag picks up from
there.

## Open tools from the title bar

Select **Inspect** at the right of the title bar to open the inspector, and
select it again to close it. Reopening returns to the tool you last had open.
To choose a specific tool first, press `Ctrl + K` (or click the search field)
and choose **Project Files**, **Agent Changes**, **Agent Run Record**,
**Mesh Overlaps**, **Project Settings**, **Repository**, **GitHub Issues**,
**GitHub Pull Requests**, **Circuits**, **Agent History**, **Notes**,
**Machine Load**, or **Token Use**. Inside the open inspector,
the row of icons at the top switches between the tools you have opened — hover
an icon for its name — and the grid button beside them lists every tool.
The command palette's empty search shows compact rows with a name and
icon. The highlighted row marks the current choice; hover a tool for optional
help. In the palette, Up/Down move through the rows and wrap at either end;
Enter opens the highlighted tool while typing stays in the search field.
Above the tools, **Recent** lists the last things you ran from the palette,
with how long ago; Up/Down reach those rows first.

Tabs under the search field narrow the palette: **All**, **Commands**,
**Nodes**, **Spawn** and **GitHub**. Each tab shows the character that selects
it when typed first (`>`, `@`, `/` or `+`, `#`), so typing `@` and clicking
**Nodes** do the same thing. Press `Ctrl + Tab` (or `Ctrl + Shift + Tab`) to
move between tabs without losing what you typed. A tab with nothing typed
after its character lists its recent items first.

**Usage**, **Settings** and **Mobile** have title-bar buttons on wider windows
and move into **More** when space is limited. **More** holds those controls and
**Help & Support**; it is absent while the utilities have their own buttons,
and Help & Support remains available from Settings and the command palette.

Settings opens with focus on **General**. Use Up/Down to select a section
(wrapping at either end), or Home/End to select the first/last section. Tab
enters that section; switching sections preserves unsaved drafts. If you try
to close with unsaved changes, **Keep editing** returns to your previous
control and **Discard changes** closes Settings.

Sidebar colour and provider-picker controls have enlarged targets around
their compact icons. Suspended agents show **Resume** and failed agents show
**Restart** when available, without needing to hover the row. The close icon
remains visible and identifies the node in its accessible label.

Select a row in **More** to open it and close the menu. Use Tab and Enter to
choose a row, or Escape to close the menu and return focus to **More**.
Clicking outside also closes the menu.

The inspector groups **Project Files** and **Agent Changes** under **Files &
changes**, and **GitHub Issues** and **GitHub Pull Requests** under **GitHub**.
Switch subviews inside the panel. When the selected project has a GitHub
remote, the GitHub subview buttons show their current open issue and pull
request counts and refresh while the panel is open; if a count is unavailable,
the button shows only its name. The header shows the tool name, then its
current scope. Host-wide tools apply across projects; Mesh and Agent tools
follow your selection: choose another project in the sidebar to change what Mesh
tools show, or focus another agent to change what Agent tools show. Files
shows the working tree, while Agent Changes compares against the point where the
agent branched from the base named above its list, or against HEAD when that
base cannot be found. Commands still open the exact requested view. The last
Files subview is restored when you restart.

**Agent Run Record** shows what the focused agent did during its run: the
prompts it was given in order, the commands it ran (with test, build and lint
commands called out and exit status where the harness transcript records one),
the files it changed with a link to **Agent Changes**, the commits it made
since its Base Ref, and its final message beside the last recorded test, build
and lint results. It is read-only: it does not run verification or judge the
work. If the harness has no readable transcript, it still shows the node's
status, changed-file summary and commits, and says why the transcript layer is
unavailable.

**Agent History** finds lifecycle records across repositories, including
archived nodes. Search by name, repository, branch or session, and filter by
repository or lifecycle state. Rows are ordered by **Last changed** — the
last recorded change of state, or creation time when there is no recorded
change — so a long-lived session you used recently stays near the top; choose
**Created** to return to spawn order. Cards show when the session last
changed state (for an archived node, when it was archived) and, when known,
when its process started, so you can tell two similarly named sessions apart
by age.
**Reopen** restores an archived node to the
workspace without starting its process; **Resume** starts it separately using
its saved session when available. **Discovered sessions** scans CLI history
for the explicitly selected repository. The highlighted button is the view you
are in, and each view has its own **Refresh**.

## Mesh Channel

Choose **Channel** from the title bar's view selector, or use the speech
bubble beside a Mesh in the sidebar. The Channel fills the same workspace as Mesh Grid:
the header, transcript and composer use the workspace's full width rather than
a centered narrow column. Select another Mesh in the sidebar or title bar to
switch conversations. Choose **Mesh Grid** or open an Agent Node to return to
the node view.

Chat is the place to see how a Mesh is getting on without opening each
terminal. The header counts the nodes that are working, the nodes that need
you, the open pull requests of this Mesh's nodes and the pull requests merged
today: this Mesh's own, or everyone's when you choose **Whole repository**.
The **Team** list on the right shows every node with its status, what it last
said, how long ago, and a link to its open pull request; nodes waiting on you
are listed first. A member with unread messages shows a count in the list,
cleared when you read that member's conversation. Terminal members are shown
more quietly with a **Terminal** tag and cannot receive messages, so they are
not offered as conversation recipients. The list hides when the workspace is
too narrow for it.

The conversation shows what each node reports:

- **Messages** render Markdown. Links open in your browser, images show
  inline, a file path in backticks opens a preview of that file from the
  node's checkout, and an issue or pull request number such as `#123` links
  to the repository. Long messages collapse behind **Show full message**.
  See [Images and files in chat](#images-and-files-in-chat).
- **Pull requests** appear as a card when a node opens one; the card becomes
  a merged card when it merges, with a link to GitHub. If the Channel never
  saw the pull request open, a merge from a local node's branch is still
  credited to that node, as long as the node exists at the next check. In that
  case an archived node is credited only for the branch Buildmesh created for
  its worktree, and only if that worktree is still there at the next check.
  Every other merge in the repository is recorded under its GitHub author, and
  shows when you choose **Whole repository**. Buildmesh checks a Mesh's pull
  requests shortly after one of its nodes finishes a turn, and every ten
  minutes otherwise. It reads the repository's recently closed pull requests,
  so merges from the last three days are recorded even if Buildmesh was closed
  when they happened. A card already in the chat is updated however long ago
  its pull request was merged or closed (older plain lines without pull
  request details only settle when GitHub's recently closed list names them).
  When a pull request is re-opened, its card shows as open again at the next
  check, if a node is still on its branch.
- **Questions** appear as amber cards. When the agent listed its answers,
  choose one to draft it as a reply to that node, then press **Send**;
  otherwise use **Reply** or **Open terminal**. Text in a drafted answer that
  contains another node's `@name` is treated as literal text, so only the node
  that asked the question is addressed. The reply shows an **In reply to**
  quote naming the question, and selecting it jumps back to the question card.
  The answer is delivered as a message, so when the agent is showing its own
  selection menu, pick the option in its terminal instead. Chat offers no
  answers for a permission prompt: open the terminal to decide.
- **Status changes** and finished **Circuit Runs** are compact lines; several
  in a row fold into one line you can expand.

Use the tabs under the header to narrow the conversation: **Activity** shows
every kind of message, **Needs you** lists the nodes waiting on you right now,
and **Pull requests** shows only pull request cards. If you send a message
while one of those narrowed tabs is open, chat switches to the conversation
the message belongs to: that member's view for one recipient, or **Activity**
when the message goes to several. Choose a member in the Team list to see only
your conversation with that node; while it is open, a message without an `@`
tag goes to that node. Choose **Companion** there to see only your
conversation with Companion.

Once the Channel holds a pull request, two buttons at the end of the tab row
choose whose pull requests you see. **This Mesh**, the default, shows the ones
credited to this Mesh's nodes. **Whole repository** adds the merges by
everyone else. The choice applies to the conversation, the recap and the
header's merged count, and Buildmesh remembers it for each Mesh. It hides no
other kind of message, and unread counts still include the merges it hides.
Companion counts everyone's merges under either choice, so **What merged
today?** can list more than the header counts.

The desktop app records each Mesh's conversation whether or not its chat is
open: what a node said when it finished a turn, questions, pull requests and
finished Circuit Runs. When Buildmesh starts, it catches up on the last three
days from the nodes' transcripts, the repository and the Circuit history, so
updates from before a restart are included. Work an agent did while
Buildmesh was not running is included only when the agent left a transcript.

When you come back after ten minutes or more, chat opens on a recap of what
happened while you were away: pull requests merged and opened, questions
asked, nodes that finished or failed, and Circuit Runs. A **New** line marks
the first message you have not seen, and a small dot beside the Mesh in the
sidebar says it has unread messages, including ones saved before a restart;
hover the dot for the count. The speech bubble that opens the Channel appears
when you point at a Mesh or select it. A Mesh counts as read once its conversation is scrolled to the
latest message in a visible window; leaving while scrolled up keeps the
count. **Recap** in the header opens
the same summary for the last hour, today or the last 24 hours.

The conversation is stored by the desktop app rather than by one window: it
keeps the latest 2,000 messages per Mesh, and a message sent from the Android
app appears here while one sent here appears there. Node names
in messages stay current: renaming a node updates its earlier messages, and
once a node is archived or deleted its messages stay but show the name muted.
Read state is per device: the **New** line and the unread count follow the
device you are reading on.

The Android app shows the same conversation. Open a Mesh, choose **Channel**,
and the header counts, the Activity / Needs you / Pull requests tabs, the Team
list, the message, pull request, question and status rows, and the recap are
the ones you see here with **Whole repository** chosen: the app always shows
the whole repository's pull requests. The message box works the same way: `@`
opens the mention menu, the footer shows who will receive the message, and
Companion's steps, confirmation and cancellation are answered from the phone.
A file path opens that node's changed files, since the phone has no editor.
The conversation opens at the latest message and stays there as new ones arrive.
Scroll up to read earlier messages without being moved; scroll back to the end
to follow again.

Messages go to Companion by default. Ask it how the Mesh is getting on, to
investigate a report, direct an existing node, or spawn a Worktree Node for a
new task. The buttons above the message box (**Catch me up**, **Who needs
me?**, **What merged today?**, **Status of every node**) send that question
to Companion in one click. In a Mesh's chat Companion answers as the manager
of that Mesh's nodes: it checks node health, pull requests and Circuit Runs,
leads with the answer, and links the nodes and pull requests it mentions. It
uses recent messages for context and scopes its tools to the channel's Mesh.

### Let Companion act on the Mesh

In a Mesh's chat you can instruct Companion instead of each node. It can:

| Ask for | What Companion does | Needs your confirmation |
|---|---|---|
| "How are the agents getting on?", "What merged today?" | Reads each node's status and transcript tail, and counts pull requests, open questions and Circuit Runs from the Mesh's chat record | No |
| "What has fix-login changed, and did its tests pass?", "What does the review on PR 88 ask for?" | Reads the node's files, diffs, commits and test results, or the pull request's reviews, comments and checks | No |
| "Create an issue for the flaky retention test" | Drafts a title and body, and optional labels, for the Mesh's GitHub repository | Yes |
| "Comment on issue 3213 that this is fixed" | Drafts a comment on that issue | Yes |
| "Close issue 3213 and label it fixed" | Closes or reopens the issue, or adds and removes existing labels | Yes |
| "Tell fix-login and release to rebase and re-run" | Sends one message to each named node | Yes |
| "Start a node on issue 3213", "Spawn a node to fix the flaky test" | Starts a Worktree Node from the issue or prompt with the Mesh's default Launch Configuration, unless you name another | Yes |
| "Run the review Circuit on this prompt" | Queues the prompt on the Mesh's enabled issue review Circuit | Yes |
| "Review fix-login's work", "Pause run 41" | Starts a review of a running node's work, or pauses, resumes, starts or cancels a Circuit Run | Yes |
| "Stop those two nodes", "Switch the unstarted reviewers to Codex" | Stops nodes (optionally deleting their worktrees) or changes reviewers that have not started | Yes |

Everything that changes something appears first as a card in the
conversation. The card shows exactly what will happen: the issue's title and
body, the comment, or each recipient and the text they will receive.
Choose **Confirm** to run it or **Cancel** to drop it. Until you confirm,
no issue is filed, no message is sent and no node is started or stopped.
Companion cannot confirm on your behalf.

After you decide, the same card shows the outcome:

- **Done** with the result: a link to the new issue or comment, the nodes
  that received the message, the node that was started, or the queued
  Circuit Run.
- **Partly done** when some recipients or nodes succeeded and others did not;
  each failure is listed beside its name.
- **Failed** with the error, when Buildmesh could not confirm the action
  for any recipient or node.
- **Cancelled** when you declined. Nothing was changed.

A message Companion delivered also appears in the conversation as its own
entry addressed to the node, like a message you sent yourself. Cards are
saved with the conversation, so what Companion did stays visible after a
restart. A card that was still waiting for your answer when Buildmesh closed
shows **Not run**, and one that was running shows **Interrupted**: check the
result before asking again. If Buildmesh cannot save a card to the
conversation, Companion does not ask and does not act; it reports the failure
instead. A card marked **Outcome not recorded** means the action was decided
but its result could not be saved: ask Companion what happened before
repeating it.

Companion works inside the Mesh whose chat you are in. A node, issue or
Circuit in another Mesh is refused. It does not merge pull requests, push,
or rewrite history. Labels on a new issue must already exist in the
repository. Progress counts come from the chat's saved record of the Mesh,
which holds the latest 2,000 messages, so they match the **Recap** for the
same period.

To message one or more nodes directly, type `@` in the message box. A menu
opens above the chat bar listing Companion and the non-terminal nodes in the
Mesh; keep typing to filter, move with the arrow keys, and pick with Enter,
Tab, or the mouse. Escape dismisses the menu. A message with one or more `@`
tags goes **only** to the tagged recipients — tag several nodes to fan out, or
add `@Companion` explicitly when the assistant should join in. The footer
under the message box shows who will receive the message. Mentions in
the middle of a sentence stay part of the text; leading tags are stripped
before delivery. Use **Reply** beside a node's report to insert its `@` tag
automatically. When your text would read as part of another node's name, a
comma is put between the tag and the text; it is not sent. Enter sends the
message and Shift+Enter adds a line.

### Images and files in chat

A message that links to an image in its node's checkout, such as a Markdown
link to `docs/pr-screenshots/x/after.png`, or names one in backticks, shows the
image inline. Your messages and Companion's use the Mesh's own checkout. PNG,
JPEG, GIF, WebP and SVG images up to 10 MB are shown; Buildmesh checks the
file's content, not only its name. Files outside the checkout are never read:
a path that leaves it through `..` or an absolute path elsewhere stays plain
text, and a path that leaves it through a symbolic link shows a note instead.
When an image has moved, is too large or is not an image, a short note
replaces it.

Select an image to see it full size. A web image offers **Open in browser**;
an image from a checkout offers **Open in editor**.

Select a file path to open a read-only preview inside Buildmesh. A path with a
line number, such as `src/main.rs:120`, opens at that line and highlights it.
Text files up to 1 MB can be previewed. **Open in editor** in the preview
opens the file in the program set as **External editor** in
**Settings → General → Behaviour** (for example `code`, or the full path to
your editor). Buildmesh starts that program with the file as its only
argument, without a shell, instead of asking the operating system to open the
file. A script an agent mentions, such as `run.ps1` or `tool.py`, therefore
goes to your editor rather than to the program its file type is associated
with. Set an editor here, not a shell or interpreter. Until an External editor
is set, the preview explains how to set one. Clear the field to stop chat from
opening an editor.

## Coordinate agents with Companion

Open the Command Omnibar and type `?`, press Tab on an unscoped query, or
select **Ask Companion**. Try "Which nodes need feedback?" or "Spawn three
nodes for the top bug issues in buildmesh". Commands and scoped searches
(`>`, `@`, `/`, `#`) remain available; scoped spawn recipes keep their Tab
prompt shortcut.

Companion knows which Mesh and node you have on screen, so "what is this node
stuck on?" works. It also remembers your last six questions and its answers in
the Omnibar and Relay until you close Buildmesh, so you can follow up with "tell
it yes". A Mesh's chat uses that chat's own messages instead.

**Settings > Providers > Provider defaults > AI Assistant** selects the
inference Launch Configuration independently of auto-naming and node spawning.
The selection falls back to the app default, then Claude Code. It uses the same
background inference capabilities as auto-naming, including the saved model
and effort settings. The picker explains why unsupported configurations are
unavailable: a harness must support background inference on the host, provider
routes need adapter routing support, and extra CLI arguments are rejected.
Native configurations use the harness login; explicitly selected API provider
routes use their configured credentials and billing. Check that login or route
if inference fails. **Settings > General > Companion AI** sets the per-task
spawn limit (default 5, maximum 10). Within one task, a later spawn call for a
prompt or issue Companion already requested is refused and reported.

Without asking, Companion can read:

- a node's messages, changed files, diffs, commits and test results
- GitHub issues and pull requests, with their comments, reviews and checks
- Circuits, their runs and what queued runs wait for
- which nodes changed the same files
- the machine's load and your providers' usage limits

It can also file, comment on, label, close and reopen GitHub issues, message
nodes, spawn isolated Worktree Nodes, start a review of a node's work, and start,
pause, resume or cancel a Circuit Run. It does not merge or push pull requests.
New nodes use the Mesh's launch defaults unless the request names a different
Launch Configuration. Tool progress and partial failures appear in the sheet;
a delivery note such as **Staged; press Enter to submit** means the target has
not taken the message yet.

Every action that changes something requires inline confirmation: filing,
commenting on or changing an issue, messaging nodes, spawning nodes, starting a
review, starting or controlling a Circuit Run, stopping nodes, deleting their worktrees, and changing reviewer
configurations. The confirmation shows the full draft. See
[Let Companion act on the Mesh](#let-companion-act-on-the-mesh) for the cards
a Mesh's chat shows. Deleting a worktree can discard uncommitted files.
Reviewer configuration changes apply atomically to reviewers whose steps have
not started; an already-started reviewer requires a fresh review. Enter activates
the focused confirmation button; Escape rejects the pending action.

Close the Omnibar to continue working while Companion runs. Closing it leaves
Companion, so the next time you open the Omnibar it shows the command search.
While a task runs, the violet title-bar pill reopens progress and offers
cancellation; once it finishes, the pill goes away and a toast shows a short
summary of Companion's answer, or the error. The toast appears once and stays
readable in the notifications history (the bell) after it fades.
**Cancel task** stops inference and prevents subsequent actions; an operation
already provisioning a node finishes before cancellation settles. Completed
spawns remain visible and are not rolled back. Tasks are single-intent and
in-memory: closing the app ends the task, and only one task can run at once.

## Relay

Relay shows every Mesh at once. Use it to see which agents are waiting on you,
which have gone quiet, and what finished, without opening each Mesh.

Open it with **Relay** in the title bar, `Ctrl+Alt+R` (`⌘⌥R` on macOS), or
**Switch to Relay** in the command field. Selecting **Relay** again takes you
back to the terminals. Buildmesh reopens in whichever one you left it in.

When agents are waiting, the **Relay** button shows an amber number: how many
nodes need you. It shows nothing when none do. In a narrower window the
**Relay** button folds to an icon.

### What Relay shows

The Mesh sidebar stays on the left, with the same status marks as in Workspace.
Selecting a Mesh or node there opens it in Workspace. Relay itself is one
column, and each part appears only when it has something in it:

| Part | What is in it |
|---|---|
| **Needs You** | One line for each node that asked a question, wants a permission or waits for input, and each Circuit Run that paused for you. Oldest first. |
| **Stalled / At risk** | A running node with no activity for 20 minutes (**Quiet**), or one that failed three times in a row (**Error loop**). |
| **Working** | How many nodes and Circuit Runs are working. Select it to list them, with what each last reported and for how long. |
| **Open pull requests** | How many are open across every Mesh, and how many are ready to merge. Select it to list them. See [Open pull requests in Relay](#open-pull-requests-in-relay). |
| The timeline | What every node and Circuit Run reports, oldest at the top. |

Relay remembers whether the working list is open.

Relay is built from what Buildmesh already knows. It does not ask a model
anything, so keeping it open uses no tokens.

### Open pull requests in Relay

Select **GitHub** above the timeline, or the count itself, to list every open
pull request of every Mesh whose `origin` is on GitHub. Those that are ready to
merge come first and drafts last. The list on the right of the filters narrows
it to one Mesh.

| On a row | What it does |
|---|---|
| Mesh and node name | Open the Channel, or the node whose branch the pull request is from |
| Title | Opens the pull request on GitHub |
| State | **Ready to merge**, or what is in the way: failed or running checks, conflicts, a missing review |
| **View** | Shows the changed files over Relay. **Back to Relay** or `Esc` returns. |
| The agent button | Starts a reviewer agent on it, as in the Probe's Pull Requests tab |
| The merge button | Merges it and deletes the branch, after you confirm. The arrow beside it chooses squash, a merge commit or rebase. |

A merge applies to the commit that was listed. If someone has pushed since,
GitHub refuses it and the row asks you to look again. A row also says when the
pull request has changed since you viewed it. You can merge while optional checks
fail or run, as on GitHub; the row says so.

The list is read when you open Relay, every five minutes while it is open, and
when Buildmesh sees a pull request open, close or merge. **Refresh** reads it at once. A
repository that cannot be read is named, and its last known rows stay without
a working merge button.

### When you have been away

Leave Buildmesh alone for 30 minutes and, when you come back, Relay opens with
**While you were away**. There is nothing to set: it starts from your last
click, key press or scroll.

| Part | What is in it |
|---|---|
| **Stopped with an error** | Nodes that failed |
| **Finished** | Nodes that stopped while you were away or just before, each with its last message. **Reply** starts a message to the node in the box below; **Open** opens it. |
| **Still going** | Nodes and Circuit Runs that are working, with the latest update. Select the number of updates to see the last five. |
| **Older nodes, nothing new** | One line for the nodes that finished before you left. Select it to list them. |

The timeline below is complete, and opens at a line that marks when you left.

The briefing folds to one line when you have opened or answered every finished
node, after about five minutes of using Relay, or when you select **Fold**.
**Show briefing** opens it again for the next half hour. If you only look in and leave, the next
briefing still starts from when you first left.

### The timeline

Each row has a time, the node it came from with its Mesh below (beside it in a
narrow window), an icon, and what happened. The bar beside the name has the Mesh's colour. When one node
reports several times in a row, its name is on the first row and the bar carries
on down. The name appears again after ten minutes, on a new day, and on
a question or a failure. The icon says what kind of event it is:

| Icon | Event |
|---|---|
| Amber ring with a dot, on an amber row | Something waits for you. It is the mark the sidebar uses for the same node. |
| Tick | A question that has been answered |
| Red cross | A node or a Circuit Run failed |
| Green branch | A pull request was merged |
| Grey branch with an arrow, or with a cross | A pull request was opened, or closed without merging |
| Circle with a plus, or with a tick | An issue was opened, or closed |
| Two arrows | A Circuit Run finished or was cancelled |
| Small dot | An update: what an agent found, decided or finished |
| Arrow | A message from you |
| Star | Companion |

**Finished:** in green marks the last message of a node that has stopped.

Updates are the longer messages agents write while they work, and shorter ones
that report a finding. Short notes and status changes stay in each Mesh's
Channel.

Select a Mesh name to open its Channel, a node name to open the node, and a
Circuit Run to open it in the Circuits panel. A name that cannot be selected
belongs to a node that has been closed.

A long message shows its first lines; select it to read the rest. **Full
messages** opens all of them.

Issues and pull requests appear for every Mesh whose `origin` is on GitHub,
whoever opened or closed them, if your GitHub login may list its issues. Each row is placed at the time GitHub recorded and
links to GitHub. Buildmesh looks when an agent ends a turn in that Mesh, and every ten
minutes otherwise, so a row can arrive a few minutes late. After a start it
goes back three days.

A Circuit Run row names the work it ran for, how long it ran and, if it failed
or was cancelled, the step it stopped at. Its number is in the tooltip.

Use **Needs you**, **Updates**, **Merged**, **GitHub**, **Circuits**,
**Failed** and **Messages** to choose what the timeline shows. You can select more than one;
**All** clears the choice. The list on the right of that row shows one Mesh.
Relay remembers these choices.

While Relay is showing, **Zoom** in the title bar changes the interface text
size, which is the text Relay draws. **Inspect**, Usage and Notifications open
beside Relay as they do in Workspace.

To clear a Mesh's unread Channel dot without opening the Channel, right-click
the Mesh in the sidebar and select **Mark Channel read**.

### Write in Relay

As you type, a line under the composer says where the message will go.

| You type | What happens |
|---|---|
| Plain text | Companion answers across every Mesh. |
| `@mesh` and a message | Companion answers for that Mesh. |
| `@mesh/node` and a message | The message goes straight to that node, and is copied to the Mesh's Channel. The node's next reply appears in Relay. |
| `/open @mesh` or `/open @mesh/node` | Opens the Mesh or node in Workspace. |
| `/channel @mesh` | Opens the Mesh's Channel. |
| `/spawn @mesh` and an optional prompt | Opens the spawn dialog for that Mesh. |
| `/workspace` | Returns to Workspace. |
| `/help` | Lists these commands. |

Point at a message in the timeline and select **Reply** to add its node's
`@mesh/node` to the box. What you have already typed stays, and replying to a second
node addresses both. A tag for a whole Mesh at the start is replaced. When your text
would read as part of another node's name, a comma is put between the tag and the text;
it is not sent. A message whose node has failed or been closed has no **Reply**.

Type `@` to pick a Mesh or node from a list. To write an `@` that addresses
nobody, type `\@`. You can name up to 32 nodes in one message.

Selecting an offered answer on a Needs You card writes it into the composer.
Nothing is sent until you press **Send**.

After Relay takes you into a Mesh, **Back to Relay** in the title bar returns
you.

### Use Relay on your phone

In the Android app, select **Relay** in the bottom bar. An amber number on it is
how many agents and Circuit Runs need you. It shows the same cards, timeline and
composer as the desktop, with these differences:

- The Mesh filter and **Full messages** are in the menu beside the filters.
- **Open run** opens the agent that the Circuit is running on.
- `/spawn` opens **Capture** for that Mesh, and `/workspace` opens **Agents**.
- Back returns you to Relay from anything you opened there.

The desktop must run a version that has Relay.

### Let Companion act across Meshes

Companion in Relay can propose the same actions as in a Channel, across more
than one Mesh. Each proposal is a card that lists every target as
`mesh / node` and waits for **Confirm**. If a node has gone by the time you
confirm, the card skips it, says why, and ends **Partly done**.

Companion runs one task at a time. If you send while it is working, Relay says
so and offers **Cancel & send**. Messages to a node are not affected.

### Limits

- The 20-minute and three-error thresholds are fixed.
- After Buildmesh restarts, the count of errors in a row starts again from
  zero, and a node's reply to a message you sent before the restart appears only in
  its Channel.
- Read state for Relay and each Channel is kept on the desktop, so it is the
  same on every window and in the Android app. The browser client on a phone does
  not show Relay.
- The briefing is on the desktop only. A node that was cut off when Buildmesh or
  the computer closed appears as finished, with the last thing it said.
- If Relay says it could not load, select **Retry**. If it keeps failing, see
  [Get help and report a problem](#get-help-and-report-a-problem).

## See which scope you are looking at

The control left of the view modes always names what the canvas is showing.
When a single Mesh is in scope it reads that Mesh's name; otherwise it reads
the scope and the node count, such as **All meshes · 3 nodes**, or **all
meshes · 3 nodes** in Pinned — there the highlighted view-mode segment is what
names Pinned, and the control's accessible name spells it out as **all meshes
· 3 nodes (Pinned across meshes)**. The accessible name repeats the visible
text first, so speech control can find the control by what is on screen, and
it repeats the node count only once — the mode word that follows carries no
count of its own. In **Single** it names the Agent Node you are soloing and
its Mesh. On narrow windows the name collapses to an icon; hovering shows the
scope in full.

Choose **All Nodes** to leave Mesh scope. It is the only route out, and it
clears the Mesh selection.

Open the same control to choose a Mesh. The list shows every Mesh with a tick
beside the current one. Choosing a Mesh moves the canvas to that Mesh's nodes
and retargets the Mesh-scoped tools in the inspector — Project Files, Project
Settings, Repository, GitHub Issues and Archived Nodes all follow. Choosing the
Mesh you are already in returns the canvas to its grid. Escape or a click
outside closes the list and returns focus to the control, leaving the scope
unchanged.

Entering **Mesh Grid** with no Mesh selected asks which Mesh you meant rather
than guessing one. The canvas stays on its "no Mesh selected" state until you
choose, and the picker opens with focus inside it so you can tab straight to
the list. `Ctrl+Alt+G` (`Cmd+Alt+G` on macOS) rotates through the view modes
and asks the same way.

One scope change announces itself. Deleting the Mesh you are looking at tells
you the canvas moved to **All Nodes**. It is a reminder only — the view still
changes.

Pinned nodes have a pushpin beside their name in the sidebar and in the card
header or session tab. In **All Nodes** or **Mesh Grid**, you can spot them
among the other nodes. Use **Pin node** or **Unpin node** from the sidebar
context menu or the card's actions menu. Choose **Pinned** to filter the grid
to pinned nodes across Meshes.

## Find agents that need attention

Live Codex and MiniMax Code nodes can automatically continue after supported
temporary provider failures. Their status explains the retry delay; typing
cancels a pending attempt. Policy rejections and unknown failures need manual
inspection. See [provider-error recovery](troubleshooting.md#an-agent-stops-on-capacity-or-connection-errors)
for retry limits and exceptions.

An agent that needs you is marked where it lives. In the sidebar, a mesh whose
agent is waiting on input, has failed, was lost, or is paused opens itself, so
that agent is on screen without a click, and its status mark says which state
it is in. The agent's row offers **Restart** for a failed session and **Resume**
for a paused one that has a saved session identity.

To work through them across repositories, open **Agent History** in the Probe
panel. Its **Lifecycle** view lists agents from every repository; in the
**All lifecycle states** dropdown, choose **Needs attention**, **Error**,
**Lost** or **Suspended** to list exactly those. Each of those rows opens that
agent's terminal, and offers **Retry** for a failed or lost one and **Resume**
for a paused one that has a saved session identity.

Beside the view switcher, the sliders button opens **Filters and sort** for
name, provider, status, sort and direction. Type in **Filter by name** to narrow
the grid; the grid-search shortcut opens the panel with that box focused. It is available in **Mesh Grid**,
**Pinned** and **All Nodes**, and hidden in **Single** and **Chat**. While a filter, a name
or a sort is set, the button shows matching nodes out of the nodes in scope;
with nothing set it is just the icon. While any of them is set, the name of
each active filter also appears above the grid — the search text, the
provider under its readable name (a saved launch configuration shows the
name you gave it, not its stored id), the status and any non-default sort —
with how many nodes match out of the nodes in scope. Press a name there, or
a chip in the panel, to remove only that one; **Reset all** clears the
search, both filters and the sort together, which is a wider action than
clearing the search text. Your choices survive a restart, including a
filter with no matches: the row above the grid still names it, so you can
see why the grid is empty and remove it without opening the panel.

## Configure Autopilot Circuits

In the Circuit editor, **Add node** opens or closes the node palette. It starts
closed in a narrow editor. The palette occupies its own panel, and narrow
editors show the palette, node inspector or Run History one at a time. At the
smallest widths the panel sits below the canvas.

In **GitHub Issues**, use the tag button beside an issue to change its GitHub
labels. Search the repository's labels, then check or uncheck one to add or
remove it. Changes save individually; permission and network errors
leave the displayed tags unchanged so you can retry. Create or rename repository
label definitions on GitHub.

Labels watched by an **enabled Autopilot Circuit on this mesh** appear first,
highlighted in violet with a lightning indicator. This includes `ready-for-agent`
when it is the configured issue trigger, and any custom trigger labels. Hover
for the Circuit name. Disabled Circuits and PR-label triggers do not highlight
issue tags. The indicator means eligible for pickup on a poll; dependencies,
existing runs, and capacity still determine when work starts. Removing a trigger
label does not cancel a run that has already started. Circuit status refreshes
while the Issues inspector is open and with **Refresh issues**.

Open **Circuits** to configure automated flows and their triggers. **Max concurrent
circuit runs** controls how many runs the selected mesh runs at once. Pausing a
running run releases its slot so queued work can advance; resuming returns the
run to the queue with its progress intact, and it continues when a slot is free.
For queued work, **Start now** admits that run over the mesh limit when you know
there is room; the optional app-wide agent pool still applies. Settings > Autopilot > **Circuit agent pool size** adds an optional cap on agents
across all meshes; leave it empty for no global cap, or use 0 to pause new launches.

The **Activity** view opens on a summary of what the circuits on this mesh are
doing: active runs in Activity (running and paused, though only running uses a
slot), runs waiting to start, and finished runs that are
still asking for a decision. The summary names whichever of those needs you
first, so a mesh with a backlog or a failed run does not read as an all-clear —
**No active runs** says only that no run is executing at that moment. Choose
**Review in History** to open the finished runs that need a decision, or
**View queue** to reorder or cancel the waiting ones. When a queued run is waiting because every run slot is busy, the queue lists
the running runs holding the slots with **Pause** actions and offers **Start now**
on the queued run. Resumed runs appear as continuing work with a **Resumed**
label. When the count of runs
asking for attention is unavailable, the summary says so instead of reporting
an empty mesh.

The **Queue** view also accepts free-text prompts. Write the task and choose
**Queue prompt** to turn it into a pending full review run. With one enabled
issue-review circuit Buildmesh assigns that circuit automatically; when several
are enabled, choose the circuit in the composer. If none is enabled, the composer
explains the missing prerequisite. Prompt runs wait in the unified admission
queue with the other pending circuit runs shown there, so the same drag handles,
keyboard reordering, top/bottom controls and cancellation actions apply to them.

Agent steps use their explicit launch configuration, then the mesh default, then
the application default. Review agents use their configured reviewer selection:
a per-run or circuit reviewer, then the project's Reviewer provider override,
then Settings > Providers > Reviewer provider, then the reviewed agent's
provider. The Pull Requests probe's primary spawn is a reviewer, so its default
uses the project Reviewer provider override, then the application Reviewer
provider, then the project default provider chain.
Settings > Providers > **Circuit classifier provider** selects the background
launch configuration used to classify reports. It defaults to Claude Code and
is independent of agent and reviewer defaults. Select a host-native
configuration whose harness supports background inference. Claude Code
configurations may use compatible provider routes; the other harnesses use their
native login. Saved model and effort settings apply; for example, save a Codex
configuration with model `gpt-6-luna` and effort `low`, then select it here.
Codex uses its existing login and supports model and effort settings without
extra CLI arguments.

The same picker also offers **SubQ Snap**, an HTTP decision service that
answers in well under a second instead of starting a CLI. It is opt-in: in an
evaluation against a CLI classifier (Gemini through Antigravity) it was less
accurate, mostly by calling unfinished work finished, and it sends the text of
each classified report to SubQ, where SubQ's data retention terms apply. To use it, create a key in the SubQ console and paste it into
Settings > Providers > **SubQ API key**; on Windows the key is kept in
Credential Manager, not in `preferences.json`. Then choose **SubQ Snap** as the
Circuit classifier provider. **SubQ Snap model** names another Snap model;
leave it empty for `subq-snap-1.3`. An answer Snap gives with less than 0.8
probability counts as "could not tell", so the gate retries instead of acting
on a guess. Choose another classifier at any time to stop sending reports to
SubQ.

After five unsuccessful classifications, the step remains **Unverified** with
the last failure displayed. Automatic retries stop, including after an app
restart. Restore the configured backend, then use **Recheck evidence** to retry.

A **Deterministic Verification** step runs a command you choose and routes on
Green or Red. It runs in the worktree of its **Target agent**, with that node's
worktree variables. With no target set it uses the nearest agent before the
step, so in a circuit with an implementer and a reviewer, name the one whose work
the check is for. A run that has no agent checks the Mesh folder. The time limit
is 120 seconds unless the step sets another.

Circuit Run History shows the folder, the commit and the end of the command's
output. A command that does not finish in time, a missing program and a missing
worktree show as **Could not run**. That stops the run without using one of its
retries, because it says nothing about the agent's work. Correct the cause, then
retry the step.

Issue-driven review flows prepare a draft pull request. Customize prompts and
publication steps in the Circuit editor. The shared wrap-up template is stored in
`circuits/finish.md` under the application data directory. By default it asks the
agent to run the verification command named in the project's agent instructions
(such as `npm run verify`), fix what its change broke, and report, rather than
fix, failures its change did not cause. A copy Buildmesh seeded and you never
edited follows the current default; once you edit it, your text is kept.

A review started from the title bar's **Start review or circuit** control and an
issue-driven review flow run the same loop:

1. The implementation agent commits, pushes and opens a pull request before any
   review starts. An issue-driven flow does this in its wrap-up. The agent checks
   that the PR title and description match the full change and the verification
   it ran, and repeats that check after addressing feedback.
2. One reviewer agent reviews the work. When it requests changes, its findings go
   to the implementation agent, which commits and pushes fixes. The same reviewer,
   still open, is then asked to review again, up to the round limit.
   For issue-driven PRs, Buildmesh checks that the commit in the verdict matches
   the current pushed PR head and the reviewer's clean, assigned worktree. If that
   check fails, review the current head and use **Check again**.
   Reviewers request changes for concrete fixes or verification the implementation
   agent can supply. When related findings recur, the reviewer groups the fixes
   and expected outcomes into one request. A **Blocked** verdict asks for a
   decision on product behavior or identifies an unavailable review target. For
   issue-driven reviews this includes a pushed PR head that cannot be established
   safely in the assigned reviewer worktree.
3. On approval the reviewer is closed and the implementation agent is asked to
   squash and merge the pull request. It marks a draft ready, rebases its
   branch onto the base branch the pull request targets, resolves the merge
   conflicts that rebase produces in favour of the reviewed work, pushes the
   rebased branch, and waits for required checks before merging. A failing
   required check is first treated as repair work: the agent investigates the
   failure and may correct mechanical or behavior-preserving problems within
   the approved scope without weakening the check. It stops and reports instead
   of merging only if every repair would materially change what the reviewer
   approved, a conflict cannot be resolved without changing that work, or
   permissions, branch protection or an unsafe revision prevent the merge. The
   circuit then finishes and hands the agent back to you. The agent stays open,
   so read its report to confirm the merge.

Legacy Autopilot controls are removed. Existing nodes, worktrees and history are
retained, and the previous global agent cap and custom wrap-up template are carried
forward. Old mesh-level Autopilot settings have no effect on Circuit launches.

## Read a node's status mark

Each node in the sidebar and on its card title bar has one small mark. The
**circle** is what the agent is doing: solid for running, a hollow ring for
idle, a dashed ring while starting, a ring with a dot (pulsing) for a node
that needs attention, a red cross for an error, a ring with a slash for lost,
half-filled for suspended, a ring with a dot for a node whose pull request is
open, and the same ring with a dot for a node that is just ready.

A running node is a solid cyan circle; an idle node is a neutral grey hollow
ring, so the two differ by colour and by shape. A card that is waiting on you
has an amber edge along the top of its title bar; the card with keyboard focus
has a cyan border. `pending` and `spawning`
both draw a dashed muted ring (the same "Starting…" state from two code
paths); `completed` and `ready` both draw a green ringed dot (the
pre-existing ✓/green grouping). Hover the mark for its label.

When a Circuit is driving the node, a **ring** circles the mark. A violet comet
that moves round it means the Circuit is working. A held amber half ring means it
is waiting, a red dashed ring means it needs attention, and a closed green ring
means it finished. Hover the mark for a sentence describing both. If your
operating system is set to reduce motion, the comet stays still at the top of the
ring instead of circling. On a card title bar, click the mark to open that run in
the Circuits tab.

## See what an agent is doing

Rest the mouse on a node in the sidebar for a moment to see what it is doing
without opening its terminal: how long it has been in its current state and in
its session, when it last did anything, its latest tool call (**Now:** while it
is running, **Last:** otherwise), the last message it wrote, and the task it was
given. Move the pointer away to close it; the card stays open while the pointer
is over it.

The same summary leads an agent's page on your phone, under **Right now**. It
refreshes every few seconds while the page is open.

It is read from the harness's own transcript. A harness without one that
Buildmesh can read (Terminal, Kimi Code, DeepSeek Harness)
shows the times and says so; open the terminal for those. The summary shows
what the harness has recorded, so a harness that records a turn only when it
ends shows the previous activity until then.

## Talk to an agent in its Uplink

An Uplink shows an agent as a conversation: what you asked, what it answered, and
the steps in between, in the same layout for every harness. The terminal keeps
running beneath it.

On the desktop, choose **Uplink** in a node's title bar (in its menu on a very
narrow card), and **Terminal** to go
back. Your last choice is used for nodes you open for the first time. On a phone,
agents open in the Uplink, with **Terminal** and **Details** at the top.

- **Steps** are folded into one line. Open it to see each command, file and edit.
- **Send** with Enter; Shift+Enter starts a new line. Type `@` to name a file in
  the project, or drop files on the card. A message sent while the agent works is
  marked **Queued** until the agent takes it. **Not confirmed** means it was typed
  into the terminal but may not have been sent: look there.
- **Commands and skills**: type `/` to see what this agent offers in this project:
  your skills, the project's and its built-in commands. On a phone, tap **/**.
  Typing `/` later in a message offers skills. The text inserted is the agent's
  own, so a Codex skill starts with `$`. A command that is not listed still
  works: type it and send it.
- **The terminal panel** opens under the conversation when a command may show
  something there, such as `/model`. Choose in it as you would in the terminal.
  It goes away with your next message, or when you close it. **All commands**
  opens the agent's own menu there.
- **Stop** interrupts the agent, as Esc does in its terminal.
- **A permission request** has **Allow** and **Deny**. Choosing an answer to a
  question puts it in the message box for you to send. **Answer in Terminal** is
  always there.
- **Changes** (desktop) opens the diff, where you can comment on lines.
- **Hand over** (desktop) gives the task, the last reply and the changed files to
  another agent.

If the strip "Uplink is out of sync" appears, the agent is still working and only
this view has fallen behind. Choose **Switch to Terminal** to see it.

Kimi Code, DeepSeek Harness, Claude Cloud and Terminal nodes have no Uplink,
because they keep no conversation that Buildmesh can read. Freebuff's can be read
but not written to: type its prompts in its terminal. The Uplink shows steps and
edits but not what each command printed.

## Work with Claude cloud sessions

A Claude cloud session works on Anthropic's machines and pushes its work to
GitHub. Buildmesh lets you start and use one as an Agent Node, and can have a
local agent review every pull request it opens.

You need:

- the `claude` CLI, signed in with a claude.ai account that can use cloud
  sessions (an API key is not enough);
- that account connected to GitHub, with access to the repository;
- a Mesh whose `origin` is that GitHub repository, and a working GitHub sign-in
  in Buildmesh.

**Start one.** Choose **Claude Cloud** in the Spawn Menu. The new node asks what
the agent should work on; type the task and choose **Start**. On a phone, start it
from **Capture**, which carries the task. The session starts from what is on
GitHub, so push local commits first. The node has no worktree.

What happens next depends on your Claude account:

- If your account can attach to cloud sessions, you work in the session through
  the node's terminal, exactly as in `claude --cloud`. Closing the terminal or
  Buildmesh does not stop the session: the node becomes **Suspended**, and
  **Resume** reopens the same session.
- If it cannot, Claude starts the session, prints its link and exits. The node
  becomes **Suspended** straight away. This is not a failure: choose **Open on
  claude.ai** on the node to follow the session. **Resume** reports that attaching
  is not enabled for your account.

When the session opens a pull request, the node shows it.

**Review its pull requests automatically.** In **Circuits > Manage > Create a
circuit**, choose **Cloud session PR review**, then enable the circuit. From then
on:

1. Buildmesh finds pull requests that a Claude or Devin cloud session opened in
   this repository, including sessions you started on the web or your phone. It waits until the
   branch has been quiet for a few minutes.
2. A local agent reviews the pull request and posts its findings there.
3. If it requests changes, Buildmesh sends the same cloud session a short
   message that points to the review: through your `claude` CLI for Claude, or as
   a comment on the pull request for Devin. The session's next push starts the
   next round.
4. When the review approves, Buildmesh tells you. You merge; Buildmesh does not.

Each pull request gets at most three rounds. Change that with **Review rounds per
PR** on the trigger in the Circuit editor. Every round uses your plan's cloud
usage as well as the reviewer's.

**Devin** needs no setup in Buildmesh and no API key, only Devin's own GitHub
connection to the repository. If you do not use Devin, there is nothing to turn
off: no run starts and no extra request is made. Buildmesh recognizes pull
requests opened by `devin-ai-integration[bot]`, and those opened in a person's
name from a `devin/` branch whose description links to the Devin session. Reviews
of the bot's pull requests start without your approval, so anyone who can start
Devin on the repository can start one. Devin does not answer comments once its
session is archived.

Buildmesh recognizes a Claude pull request by its session link
(`claude.ai/code/session_…`) in the description or a commit message, on a branch
that starts with `claude/` or that belongs to a session open in this Mesh. Drafts
and pull requests from forks are skipped, and so is a branch that a local agent
opened from that pull request is still working on. A pull request whose author cannot push
to the repository waits for your approval before a review starts.

If something does not happen:

| What you see | What to do |
|---|---|
| No review starts | Check that the Mesh default harness, or the circuit's reviewer, is a local agent and not Claude Cloud. Check that the circuit is enabled, the pull request is not a draft, and its description or commits contain the session link. If you opened the pull request in a local node, archive that node first. Allow up to about five minutes. |
| **the cloud session could not be told** | The notification gives the reason, often a Claude or GitHub sign-in problem. The findings are on the pull request; send them from the node, claude.ai or app.devin.ai. |
| The step asks you to check whether the message arrived | Claude or GitHub gave no clear answer. Buildmesh never sends it twice. Open the session or the pull request and look, then continue the run. |
| **Attaching to an existing cloud session is not enabled for your account** | Claude has not enabled this for your account, and Buildmesh cannot change that. Choose **Open on claude.ai** on the node. |
| The node has no link and cannot be resumed | Buildmesh did not see Claude print the session's link when it started. Open the session on claude.ai. |

This support is new. Its command forms, and what Claude says when a task is missing
or attaching is not enabled, were checked with Claude Code 2.1.358. Starting,
reopening and messaging a real cloud session from Buildmesh, and Windows and WSL,
have not been tested yet. Neither has a review round with a real Devin session.

## Understand a circuit checkpoint

An **Unverified Checkpoint** means Buildmesh cannot currently establish the
evidence needed for the next circuit step. It does not mean the agent failed,
and a Done label on the agent does not by itself prove the circuit can advance.

A checkpoint is only raised for something you can act on. While an agent is
still starting, still working, or has not yet written this turn's report, the
step simply shows as running. If that wait stops making progress, the step
becomes a checkpoint when its evidence window ends, and the message names what
it was waiting for.

A run that needs you says so on its card: a **What to do next** box explains
what happened in plain words (the raw error is under *Technical detail*) and offers
the actions that apply. When the implementation has finished and another review
pass is still allowed, **Start the next review** records that and asks the reviewer to
look again. On the last allowed round, **End the review** records the same
finish and stops the review. When Buildmesh can continue that review, **Review again**,
once the run has stopped, adds more rounds. A custom circuit cannot be continued
that way: carry on in its implementation agent. Neither action approves the work.
**Check again** rereads the evidence. A repeat of evidence Buildmesh already has does
not block these actions; something new on the run still asks you to refresh first. On
a failed run, **Retry this step** runs the failed step again, and **I've done this —
continue** records that you did the step yourself and lets the run carry on. Each of
these takes one click. Only **Review passed** and **Request changes** ask you to
write something: requested changes are sent to the implementation agent, and an
approval is quoted to it if the circuit goes on to merge.

The agent's Circuit Overview also lets you nudge a run that has not moved. It says
what the step is waiting for and what happens next, with one button to move on. If
the agent asked you something, **Open** takes you to its terminal to answer. When
nothing is wrong the same button is there quietly, for an agent that finished
without Buildmesh noticing; if the agent is still working, the next step starts early.

An action that cannot work is not offered; the box says why instead, for example
that a closed agent has to be resumed from Archive before a retry. A review
approval can never be recorded on the reviewer's behalf; use **Review again**.

If a prompt could not be delivered, choose **Copy payload** in the run card,
the agent's Circuit Overview, or Circuit Run History. Paste it into the target
agent's terminal and submit it, then choose **Sent manually**.
The clipboard receives the exact prepared prompt, which may be a short reference
to its full task file. This works for feedback injections, initial prompts and
continuation prompts when a payload was retained. Copy errors stay visible and
can be retried. The confirmation records delivery and lets the circuit continue
observing the agent; it does not finish the agent's task or approve a review.
Resolve any new permission or question in the terminal as usual. If the run
changes while you act, refresh its actions before confirming again.

Some runs ask for attention only because Buildmesh recorded no outcome, not
because there is anything left to do — you may have fixed it by hand and moved on.
**Dismiss all** in the History toolbar clears these in one go, after a
confirmation showing how many runs it covers. That number is every run still
asking on this Mesh, which can be more than the list is showing — old runs past
the history window are included. It only clears the request: the run stays in
History and its card still says exactly why it wanted attention, but it stops
sorting to the top and stops being counted under **Needs attention**.

Each run is named after its implementation agent, with when it started and
finished and how long it ran. Time spent waiting in the queue is not counted.
Circuit Run History opens on the key events; **Show technical detail** reveals the
rest.

In Activity or History, expand a run and choose **Open** beside a step's agent
to return to its canvas, including the review agent. If the agent is closed,
Buildmesh restores it from Agent History. A restored agent opens suspended;
resume its saved session to interact with it again. If restoration fails, the
inspector shows the error and you can retry **Open**.

Expand the run and inspect its reason and Circuit Run History. The reason can
identify missing session/report evidence, changed input, or uncertain input
tracking. Finish or clear a real draft before rechecking; answer an actual
question or permission request in its session. **Recheck evidence** asks
Buildmesh to inspect again without repeating an uncertain external action.
Unverified agent steps also continue observing for fresh evidence automatically.

A finished report can hand work to the next gate even when a harness cannot
expose all background-task ownership. Known unfinished work and actual input
requests still block progress. Review approval and merge requirements remain
separate. A slow classification or verification operation is queued independently
so other sessions can continue being observed.

## Group nodes into tabs

In a grid with **Custom** ordering, drag a node by its title onto another node
in the same Mesh. Drop on the title or upper centre to **Group as tabs**; drop
in the lower centre to **Swap** positions. The highlighted half previews the
action. Side edges below the title still insert before or after the target.
Dragging is disabled in Pinned and Single views and with other sort orders.

The PR pill can group a node for you: click the **PR #N** chip in an agent's
title and pick **Spawn reviewer agent…**, then a harness. Buildmesh launches an
agent on that pull request's head commit — the same spawn the Pull Requests
probe's **+** performs — in its own worktree (on Meshes that use worktrees) and
groups it as another tab on the node you clicked.

With Claude Code, the review starts automatically when the agent opens; no
extra Enter is needed. Claude Code also starts the first turn automatically
for issue and Pull Requests probe launches, handovers to new nodes, and new
nodes created with an initial prompt. Antigravity does the same: it runs its
launch prompt as soon as it opens, so a Circuit's Antigravity reviewer is
not left waiting for an Enter it does not need.

This is a plain agent on the pull request, not the review loop: it reads the PR
and writes its report in its own tab without sending findings back. Use the
title bar's **Start review or circuit** control for the automated
implementer/reviewer loop that returns findings to the agent for fixes.

A group shares one viewport, with named tabs for its agents. Review and
Build/Run/Terminal tabs stay with their owning agent. Dragging a grouped card
moves the whole group, and dropping it onto another group combines their tabs.
Use **Move selected node out of group** beside the tab strip to separate the
selected agent and its review/utility tabs again. Tab arrow keys, Home/End, and
the All sessions menu work in groups too.

Groups survive app restarts in this desktop profile. Grouping only changes
the layout: agents retain their own processes, worktrees, and close actions.
If the group's title node is archived or deleted, surviving members remain
accessible. Grouping does not combine nodes from different Meshes.

### Groups in the sidebar

The sidebar shows the same groups, so you can see a pairing from either side.
Paired agents appear as one cluster: the group's title node on top and the
other agents directly beneath it at the same indent, all joined by one
continuous connector rail on the left. A hover tooltip naming every member
(with its role) makes the pairing explicit. The rail's status is the group's
combined status — if any member needs attention or errors, the group does too,
even when the title node itself looks healthy.

An agent that is not paired is drawn exactly as a single row, with no rail or
indent. Every agent in a group stays individually clickable, renameable, and
deletable; grouping is a view, not a merged node.

## Find open work in the sidebar

Tab to an agent name and press Enter or Space to select it. Press F2 to rename
the focused agent; double-clicking its name also starts a rename. Each agent row
and node title bar shows the mark for the harness or provider route that launched
it. Hover that mark to see the launch identity; when the agent started from a
saved Launch Configuration, the tooltip reads `<harness or route> | <configuration>`.

On narrow windows, terminal cards keep a readable width and the grid scrolls
within the workspace. Selecting an offscreen card brings it into view. The
sidebar and inspector yield space to keep the workspace available.

Each mesh is a card. The colour pill at the left of the card's header does two
jobs: click it to change the mesh colour, or drag it to reorder the mesh. When
you point at it, it widens and shows grip dots, and its tooltip names both
keys. From the keyboard,
<kbd>Enter</kbd> on the pill opens the colour picker. <kbd>Space</kbd> picks
the card up, the arrow keys move it, <kbd>Space</kbd> drops it, and
<kbd>Escape</kbd> cancels the move.

The mesh name is the card's select control: <kbd>Tab</kbd> reaches it and
<kbd>Enter</kbd> or <kbd>Space</kbd> switches the canvas to that mesh, the same
as clicking the name or the card. The mesh you are currently in is marked as the
current one for screen readers. Right-clicking a card and closing its menu with
<kbd>Escape</kbd> puts focus back on the mesh name, so the keyboard can carry on
from there.

Click the chevron beside the mesh name to expand or collapse the mesh's agents.
While a mesh is collapsed, a row of status dots summarises its agents — one dot
per agent, coloured by that agent's status, with the count beside it. There are
no text status labels. An expanded mesh shows the agents themselves, so the
dots are hidden. A mesh holding an agent that needs your attention or has
errored starts expanded, so a mesh asking for you is never buried behind a
click.

The header is one line where the sidebar is wide enough; the Channel and spawn
buttons move to a second line when the name needs the room. Beside the name it
carries the badges: `!` when the mesh has drifted or its
base branch is held hostage (click it to open the Worktree Manager), and a sync
icon only when a sync from upstream has failed — click it to retry. Hover the
mesh name to see how many commits the branch is behind upstream. Click the spawn button to
start an agent with the default launch configuration. The button shows the
harness icon; hover or focus it to reveal the configuration name. Long names
shorten with an ellipsis to fit narrow sidebars; the tooltip shows the full name.
The empty-mesh status stays on one line so revealing the name keeps the button
in place. Right-click the card and choose **Open Folder in File Explorer** to
open that mesh's directory in your system file manager. **Tools** opens Probe
destinations such as **Project Files**, **Project Settings**, **GitHub Issues**,
and **Agent History**. Choosing a tool also switches the canvas to the mesh
you right-clicked. **Force sync from upstream** and, for meshes with a GitHub
origin, **View on GitHub** are on the main menu.

Forcing a sync always reports back, one way or another. A toast says what
happened: how many commits were pulled, that the mesh was already up to date,
that this mesh has no remote configured, or that its branch has no upstream to
compare against. Two of those are ordinary states rather than problems, and
they get a toast only — **no card**. When the sync could not finish — the fetch
failed, the fast-forward was refused because your local changes would be
overwritten, your branch has diverged, the pull timed out, or the comparison
against upstream failed — a card also appears in **Needs attention** in the
Notifications probe (the bell in the title bar), naming the mesh, the reason,
and its path. That card stays until a later sync succeeds, and its **Retry
sync** button re-runs the sync for you. When git cannot finish the fast-forward
itself, **Spawn agent** starts the mesh's default agent in the repository root
(not a new worktree) with a prompt describing the failure, asking it to resolve
conflicts and merge or rebase the latest upstream changes cleanly without
discarding local work. Spawning the agent opens its node and leaves the card in
place until a later sync succeeds; if the default agent cannot accept a prompt,
the spawn is refused and an error toast reports why.

What the card claims depends on how far the sync got. Only one case supports a
claim about being behind: the commits were fetched and the fast-forward did not
apply, so the card says the mesh is behind. Everything else — the fetch failed
partway, or the comparison itself failed — supports no claim at all, so the
card says the upstream state is unknown. A failed fetch in particular does *not*
mean upstream was never contacted: the sync was attempted, so the app will not
tell you it wasn't.

A pull that times out is the opposite case: the fetch already succeeded and the
commits were counted, so the mesh really is behind and the card says so.

A mesh whose sync could not finish also shows the sync retry icon next to its
name, and that icon stays until a sync succeeds — click it to retry. It is
separate from the behind-upstream count in the mesh name's tooltip, which
appears only when that number is above zero. After a failed fetch the
count is whatever it was last known to be, so the two can disagree: the icon
says the last sync did not finish, while the tooltip reports the last confirmed count.

Meshes that currently have at least one open agent node sit at the top of
the sidebar, in your own drag order; every other mesh follows below, dimmed,
in the same manual order. When both groups are present, a thin **Inactive
meshes** boundary marks where the lower group begins. Nothing is hidden — all
meshes stay visible and every row keeps its spawn control, so a mesh with
nothing open is still a working row you can spawn from.

Opening the first node in a mesh moves it above that boundary; closing or
archiving its last node returns it to its manual position below the boundary.
Dragging a mesh only changes your manual arrangement — it never changes
whether the mesh sits at the top.

## Paste into a terminal

Use the terminal's **Paste** context-menu action or your usual paste shortcut.
For native Windows Grok sessions, Buildmesh asks Grok to read the desktop
clipboard directly, keeping long, multiline text in one pasted block. This
also applies to Ctrl+Shift+V and Shift+Insert. Pasting stages the text; press
Enter when you are ready to send it.

WSL sessions, other harnesses, and the mobile terminal continue to receive
clipboard text through the terminal connection.

## Respond to an agent's input request

When a Circuit agent needs your input, its toast names the agent and Mesh.
Click the message or **Open agent** to go directly to that agent's terminal
and input controls, including when it is in another Mesh or a reviewer tab.
The notification includes the question when the harness supplies it.

When the agent card shows a resolution banner for a permission request,
command confirmation, or finished turn, use its buttons or focus the banner
itself and press the key in its label. Bare Y, N, and Enter keystrokes in the
terminal remain terminal input, so answer prompts there as the harness presented
them.

The banner's line can truncate a long request. Use its chevron button (or
focus it and press Enter or Space) to read the full text the harness supplied
before you decide; long paths and commands wrap inside the card, and Escape
or the chevron again closes it and returns focus to the chevron. Reading the
details sends nothing to the agent, and the request stays pending until you
approve or deny it. If no further details were supplied, the expanded view
says so — check the terminal below for any additional context.

If the toast has disappeared, open the title-bar bell and find the request
under **Needs attention**. **Open agent** works there too, including after
restarting Buildmesh. Opening a request marks the notification read; it stays
in Needs attention until Buildmesh observes the agent resume work or leave its
input wait. Those requests then move to Recent activity. A Circuit may also
need help after an agent finishes its turn; restarting preserves that alert.
If the agent has been removed, the notification explains that it is no longer
available.

Use **Dismiss notification** on a request card to remove it from Needs attention
and the bell count, including when the agent is no longer available. This only
dismisses the notification; it does not answer the agent. If the request arrived
before startup loaded the agent, its name and Mesh update when that data arrives.

## Hand work over to another node

Select text in an agent's terminal and right-click it to hand that selection on
from the context menu:

- **Handover to new Node** creates another agent on the Mesh only when that
  harness can take an initial prompt, and pre-fills it with the selection as
  its first turn. If the Mesh default cannot take one, the action refuses,
  shows an error toast, and leaves the source terminal as it is. Change the
  Mesh default to a harness that accepts a first-turn prompt, or hand the
  selection to an existing node instead.
- **Handover to node** sends the selection to an agent you already have. The text
  is staged and then submitted, as if you had pasted it and pressed Enter.

For Codex, selections longer than 256 characters are saved in a UTF-8 file and
the agent receives one short instruction to read the complete handover. This
applies to both existing and new nodes and avoids a long Windows paste arriving
as separate messages. Each accepted handover has its own file, which stays
available until the node is deleted. If saving fails, the action reports an
error without sending the selection. A failed new-node staging attempt removes
its unstarted node; if that cleanup also fails, the error reports both failures.
A rejected existing-node handover removes only its own file. Short selections
and other harnesses are sent inline as one prompt instead of one prompt per line.

The agents this one already shares tabs with are offered first — the pair you
grouped, or a review agent spawned from this node — which keeps an
implementer/reviewer pair one click apart, and every row shows the target's
status. A handover needs a selection in the source terminal, and the target must
have a live agent process; without one the action reports the failure instead of
dispatching. If the harness does not take the submit, the text is left staged in
that node's input box, so you can press Enter (or edit it) yourself rather than
losing the handover.

## Harnesses and capabilities

The Spawn Menu lists detected harnesses. Each harness's configurations submenu
contains its saved native and compatible proxied provider recipes.
The current built-in catalog is:

| Harness | Resume after restart | Attention signal | Notes |
|---|---:|---:|---|
| Claude Code | Yes | Hook | Model, effort, extra-argument, and prefill controls may be available |
| Codex | Yes | Hook | Uses its own project trust and permission flow |
| Antigravity | Yes | Hook | Requires a supported CLI version for attention hooks |
| OpenCode | Yes | Hook | OpenCode 2.2.x, native runtime; private server per node, model overrides and regenerate through the session API |
| Grok Code | Yes | Hook | Cross-runtime hooks need working Windows/WSL networking |
| Cursor | Yes | Hook | Effort control is not available through Buildmesh |
| Kimi Code | Yes | Hook | Needs Kimi Code 0.27.0 or newer; has no transcript reader |
| MiniMax Code | Yes | Hook | Reports completed turns and clears attention when another prompt starts; supports session model selection, no effort override; launched in Full Access |
| DeepSeek Harness | Yes | None | Starts the harness's own web UI (`dsh --profile web`) on a free port and prints its URL in the node terminal; work in the browser UI rather than typing in the terminal. Circuits use its result file (below). Set extra args to `--profile <name>` to boot a different installed profile instead |
| Command Code | Yes | Hook | Needs Command Code 0.26.22 or newer for its Stop hook. If typing does nothing, see [Command Code does not accept typing](troubleshooting.md#command-code-does-not-accept-typing) |
| Freebuff | Yes | None | Starts Freebuff exactly as you would: type every prompt yourself and pick a model with `/model` inside Freebuff. Buildmesh sends it no prompts, cannot use it in Circuits or reviews, and never starts it for an agent, because Freebuff's terms require a person to start each session and submit each request. When you exit Freebuff or restart Buildmesh, the node stays suspended until you resume it. Buildmesh reads the chat Freebuff saves for the node as its transcript; Freebuff saves it when a turn ends, so the summary catches up then |
| Cline | Yes | Hook | Needs Cline 3.0.62 or newer. Manage providers with `cline auth`; Buildmesh injects account credentials at spawn |
| Meta Muse | Yes | Passive watcher | Native on Windows since v1.3.0; WSL guest otherwise. Reasoning effort is available as `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `ultra` |
| Perch | Yes | Hook | Needs Perch 2.4.147 or newer. Reports when it starts working, waits for an approval or an answer, and finishes a turn. Model and effort overrides are available |
| Devin | Yes | Hook | Native CLI (`devin`). Supports model override, interactive prefill, and transcript-backed digest and glance; validated against devin 3000.14.30821 |
| Claude Cloud | Yes, by hand | None | Runs your own `claude --cloud`. The agent works on Anthropic's machines, so Buildmesh cannot see its turns. See [Work with Claude cloud sessions](#work-with-claude-cloud-sessions) |
| Terminal | No | None | A plain shell; closing the app loses its live process |

A harness with no attention signal can still run Autopilot Circuits, as the
implementer or the reviewer. Every Circuit prompt sent to it ends by asking the
agent to write its final report to a result file once it has finished, and
Buildmesh treats that file, once it has stopped changing for a few seconds, as
the end of the turn. The node then shows Ready. This is a lower-fidelity
signal: Buildmesh cannot see a question, a permission prompt or background work
from such a harness, so answer those in its terminal. If the agent finishes
without writing the file, the Circuit waits; open its terminal and ask it to
write the file named in its prompt. A review you start on one of these agents
cannot tell when its current turn ends, so its first step waits until you move
it on from the Overview tab. Freebuff is the exception: it cannot run in a
Circuit or a review at all, because Buildmesh would have to send it prompts.
Claude Cloud cannot be a Circuit's implementer or reviewer either, because its
files are not on your computer; a Circuit reacts to its pull requests instead.

OpenCode's `opencode` command is offered once detection reads a 2.x version,
which happens after the initial startup scan, so the menu entry may appear a few
seconds later. Discovery prefers the `opencode2` alias shipped by the npm CLI,
then falls back to `opencode`. Buildmesh refuses an executable whose major is
known to be anything other than 2, and withholds it while the version is
unknown; pin the harness executable if your PATH exposes another build.
Nodes saved under the old OpenCode 1 harness id now open with this harness.
OpenCode currently requires a native runtime, with no WSL/Windows Interop
launch preparation. Extra arguments are disabled to preserve its private server
and session identity. An active developer OS sandbox is refused before API
preparation; a saved sandbox setting is ignored when that developer feature is
off. See [OpenCode 2 troubleshooting](troubleshooting.md#opencode-does-not-start-or-report-attention).

Capabilities can change with the installed CLI and runtime. Buildmesh hides
controls that a harness cannot safely honor. After installing your first CLI,
press **Check again**. After adding another or removing one, restart Buildmesh so
detection and runtime identity are refreshed.

Resume starts the harness with its saved session identity when that harness
supports it; it does not keep the original process alive through app close or a
reboot. A plain Terminal has no saved agent conversation to resume.

For the complete harness-by-harness grid — resume, attention hooks, transcript
support, model and effort controls, and platform availability — see the
[harness capabilities matrix](learning/harness-capabilities-matrix.md).

On Windows, Buildmesh bundles Microsoft's ConPTY runtime so animated terminal
updates keep the text caret in place. Codex's Astra glitter and other harness
animations remain enabled. After upgrading Buildmesh, restart the app to use
the updated terminal runtime.

## Attention hooks Buildmesh installs on disk

Eleven harnesses report their attention signal as **Hook** in the table above.
Buildmesh implements that signal by writing a hook into the harness's own
configuration before the agent starts. The hook is what lets a node show that it
is waiting for you, instead of going quiet until you read its terminal.

Claude Code's hook is written when you add the project and refreshed each time
one of its nodes starts; the other ten appear the first time you start a node
with that harness. Nothing is written for a harness whose signal is **Passive
watcher** or **None**, and no hook file exists before you add the project or
start a node from Buildmesh.

| Harness | File Buildmesh writes | Written to |
|---|---|---|
| Claude Code | `.claude/settings.local.json` | Project directory |
| Codex | No hook file — the hooks ride the agent's own launch arguments | — |
| Cursor | `.cursor/hooks.json` | Project directory |
| Antigravity | `.agents/hooks.json` | Project directory |
| OpenCode | `.opencode/buildmesh-attention2/index.ts` and `.opencode/buildmesh2/<node-id>/opencode.json` | Project directory; only that node selects its managed config |
| Grok Code | `.grok/hooks/buildmesh-attention.json` | Your user profile |
| Kimi Code | `config.toml` in its configuration home | Configuration home |
| MiniMax Code | `.claude-plugin/plugin.json` in its plugin directory | Configuration home |
| Command Code | `settings.json` | Configuration home |
| Cline | `TaskComplete.ps1` or `TaskComplete.sh` under `hooks/` | Configuration home |
| Devin | `.devin/hooks.v1.json` | Project directory |

Codex loads its project hooks from the *main checkout's* `.codex/hooks.json`,
never a worktree's own, so from a git worktree a file beside the node would
never be read (and one beside the main checkout would be shared by every
worktree node). Buildmesh therefore passes Codex's callbacks as per-launch
configuration and removes its own older entries from any `hooks.json` it finds.

*Configuration home* means the harness's own config directory — normally
`~/.kimi-code` for Kimi Code, `~/.minimax` for MiniMax Code,
`~/.commandcode` for Command Code, and `~/.cline` for Cline. For Kimi Code,
MiniMax Code and Cline you can point that profile somewhere else in
**Settings → Providers** or the harness can honour its own environment override
(`$KIMI_CODE_HOME`, `$MINIMAX_DATA_DIR`, `$CLINE_DIR`). For a node running inside WSL, Codex, Kimi
Code, MiniMax Code, and Cline resolve those paths inside the guest; the rest are
written on the host.

### What the hook does

Each hook posts the harness's own lifecycle event to the running app: a `curl`
line on most harnesses, a small PowerShell or bash script for Cline, and a short
JavaScript plugin for OpenCode.

```text
http://localhost:<app port>/api/attention/<node>
```

MiniMax Code is the one variant: its callback is node-independent and posts to
`/api/attention/mcode` instead of a node path. It also cannot read the app's
port when the hook runs, so its shared hook file lists the port of each
Buildmesh instance you have running. Every instance ignores a callback for a
node it does not own, and the instance that owns the node is the one that acts
on it — so a MiniMax node reaches the right window even when you run the app
and a dev profile side by side.

- **It stays on your machine.** The address is loopback, so the request never
  reaches the network. LAN and VPN access is a separate, opt-in feature with its
  own TLS listener; see [Remote access](#remote-access).
- **The body is the harness's own hook payload** — the event name plus fields the
  harness derives locally, such as a path to its own transcript file. Buildmesh
  adds no prompt text, no file contents, and no credentials to it, and discards
  the reply. The token Grok's command sends is read from the agent's environment
  when the hook runs; no secret is written into the file.
- **It never blocks the agent.** A hook that cannot reach Buildmesh exits
  successfully and the agent carries on. A missed callback costs you an attention
  notification, not agent work.

### What happens to your existing configuration

Buildmesh merges instead of replacing. Your own hooks, matchers, and settings
stay as they were, a later start refreshes only the Buildmesh entry, and writes
are atomic, so an interrupted write leaves the previous file readable. If an
existing file is not valid JSON — or, for Codex and Kimi Code, not valid TOML —
Buildmesh refuses to write and reports `attention hooks unavailable` on the node
instead of overwriting your file. Repair or remove that file, then restart the
node.

### Before you commit

The project-directory paths above are inside your working tree, so they can
appear in `git status`. Most are already ignored by the conventions these
harnesses ship with — Buildmesh's own repository ignores every project-directory
entry in the table above except `.cursor/hooks.json`. Review the diff and ignore
the paths you do not want tracked.

### Removing a hook

Delete the Buildmesh entry, or the whole file, and the hook stops firing — the
node's terminal becomes the source of truth again. There is no per-harness
opt-out: the next start from Buildmesh writes the hook back, so the way to keep
these files out of a project is to not spawn that harness from Buildmesh.

## Worktrees, branches, and review

By default, a new node receives a separate worktree. This prevents parallel
nodes from writing the same checkout, but it does not make the agent's work
correct or safe by itself:

- Review diffs before merging, pushing, or opening a pull request.
- A node's Build and Run utilities can run in the node worktree; root commands
  can be configured separately in Project Settings.
- Closing a node removes it from the UI first and cleans its worktree in the
  background. Folders held by an exited process or by a program that only
  watches them are freed automatically. If the directory still cannot be
  removed because a running program holds it, a **Worktree cleanup blocked**
  dialog opens. It names the node, the full folder path and the step that
  failed, and offers the recovery: copy the path or the diagnostics, see which
  processes hold the folder, release their handles or end them, force the
  removal, retry now, or keep the worktree and stop the cleanup.
  Buildmesh keeps retrying in the background while the entry is queued.
- When a project uses the worktree of a node that you close, the cleanup keeps
  the folder, its files and its branch, even when the project is only a folder
  inside that worktree. A notice names the folder. A project that reaches the
  folder through another mount is not recognised. To delete the worktree later,
  delete the project first, then use the Repository view.
- The Mesh may sync from its configured upstream before a new node is created.
  A sync warning does not silently discard the local worktree; inspect the
  Mesh health and Git status before retrying.
- Use the Repository view to understand which branch and path belong to which
  node. Do not move a live worktree behind Buildmesh's back.

One exception to that default: a Mesh over a folder with no Git repository starts
with **Use worktree** off, and its nodes work in that folder directly, because
there is no repository to cut a worktree from. Run `git init` in the folder, or
turn the setting back on in Project Settings, to give it worktrees.

The Spawn Menu that opens on the canvas states where the agent will land. Its
**Spawn location** radio pair starts on the Mesh's own **Use worktree** setting
and switches a single spawn to the other mode: **Worktree** gives the agent its
own checkout, **Mesh root** starts it in the Mesh folder. The switch applies to
that spawn only, so the Mesh keeps its setting.

New worktrees and the pre-spawn warm pool use `<mesh>/.worktrees/<name>`.
Change the application default in **Settings → General → Worktree directory**,
or override it per Mesh in **Project Settings → Worktree strategy**. Relative
directories resolve from the Mesh folder; a per-Mesh absolute path places
worktrees elsewhere. Clear the field to restore inheritance and the `.worktrees` default.
To keep the previous layout for new nodes, enter `.claude/worktrees`.
Existing nodes retain their saved paths, including older `.claude/worktrees`
checkouts; the default change does not move them.

When a project uses a pre-spawned worktree, or a folder inside it, the pool does
not delete, move or reset that worktree and does not give it to a node. This
also holds when you delete the Mesh that owns the pool, and after you delete the
project that uses it.

Buildmesh adds an in-repository worktree container to Git's local
`info/exclude`, keeping it out of `git status` without changing the committed
`.gitignore`. This also works when the Mesh is itself a linked worktree.
For IDEs that discourage nested worktrees, including
[IntelliJ IDEA](https://www.jetbrains.com/help/idea/use-git-worktrees.html),
choose an absolute directory outside the Mesh, such as a sibling
`myproject-worktrees` folder.

### Prepare each worktree and keep nodes apart

A new worktree is a bare checkout: no installed packages, and the same ports
and names as every other checkout of the project. **Project Settings →
Worktrees → Worktree environment** fixes both for a Mesh.

- **Setup command** runs once in each new worktree, for example `npm ci`.
  Pre-spawn worktrees run it ahead of time, so a new node still starts at
  once. When the command fails, the node does not start and the error shows
  the end of its output and the path of the full log; **Retry** runs it again.
  It has 15 minutes to finish. Leave the field empty to run nothing.
- **Variables** are set for the agent and for the node's Build, Run and
  Terminal. Each worktree node owns 20 ports that no other node has: write
  `{port}` for the first, `{port+1}` to `{port+19}` for the others, and
  `{slot}` for a small number unique to the node, as in `PORT={port}` or
  `COMPOSE_PROJECT_NAME=shop-{slot}`. The preview shows the values the first
  node receives.
- `BUILDMESH_WORKTREE_PORT` and `BUILDMESH_WORKTREE_SLOT` are set as well, so a
  project script can use them without any variables of your own.
- **Detect from project** reads the project folder and proposes a setup
  command and variables. It also lists ports written into project files, which
  only a change to the project can fix; **Copy instructions for an agent**
  gives you a prompt that asks an agent to make them read a variable.
  **Apply suggestions** adds what is missing and keeps what you already set.

These settings affect worktree nodes only. A node started at the Mesh root
uses your own environment. Changing them does not re-run setup in existing
worktrees. To turn the feature off, clear the setup command and delete the
variables.

## Project Settings and Repository

Two separate views cover everything you can do to a Mesh, and they never mix:
**Project Settings** is where you configure the project, **Repository** is
where you repair or clean it up. Open either from the command palette, or from
the grid button at the top of the inspector.

**Project Settings** is split into four tabs so you can tell at a glance what
kind of change you are making:

| Tab | Use it for |
|---|---|
| General | Agent setup (an agent proposes this project's settings), the project's display name and its directory on disk, plus the danger zone for deleting the project |
| Agents | The default provider, the Reviewer provider override, and whether agents run sandboxed |
| Commands | Build and Run commands, optional Root overrides, project presets, and custom mesh commands |
| Worktrees | Whether new nodes get a worktree, the starting point and mode, the pre-spawn warm pool, the worktree directory, and the worktree environment (setup command and per-node variables) |

Everything here applies to the project root. A focused node's worktree is a
different path, and these settings never change it retroactively.

Under **Agents**, **Reviewer provider** overrides the application-wide Reviewer
provider for this project. It is used by the built-in review circuit and as the
default agent spawned from the Pull Requests probe. Leave it unset to inherit
the application Reviewer provider; if that is also unset, the Pull Requests
probe uses this project's default provider chain.

Project Settings becomes editable after the selected project's settings load.
If loading fails, use **Retry**; values from the previous project cannot be
saved into the newly selected one.

**Repository** covers maintenance, and separates repairing from deleting:

- **Health and recovery** reports drift, a base branch held by a node, and
  unpushed commits, and offers the one-click Restore and Free actions. When
  Restore is blocked, or you would rather hand it over, **Resolve with an
  agent** starts an agent at the project root. It is asked to keep your local
  work, resolve conflicts and return the root to an up-to-date base branch,
  without pushing. The button uses the project's default agent, and its arrow
  opens the Spawn Menu to pick another. A healthy
  project says so explicitly rather than showing nothing.
- **Branches and worktrees** lists local branches and worktrees per
  repository, selects the merged/orphaned/clean ones for you, and prunes
  remote-tracking references. The main checkout cannot be selected, nor can
  a worktree that an agent, the pre-spawn pool or a project uses, even when
  the project is only a folder inside that worktree. A project that reaches
  the folder through another mount is not recognised. A worktree that
  you can select and that holds
  uncommitted changes is labelled **uncommitted changes**. A worktree whose
  branch is gone, or that cannot be read, has no label. The label is read when
  the list loads, so refresh the list to update it. Deleting asks for
  confirmation first, naming how many branches and worktrees it will remove and
  which of those worktrees hold uncommitted changes or commits on no remaining
  branch. A branch you delete in the same step does not count as remaining. If
  a selected worktree cannot be read, nothing is deleted and the message names
  it; deselect it to delete the rest. A worktree whose branch or folder is
  already gone can still be deleted, and the confirmation says what could not
  be checked. Deleting a worktree keeps its branch, which you can delete from
  the same list afterwards.

Both views act on the project root, never on a focused node's worktree.

Switching projects clears Repository cleanup selections and any open deletion
confirmation. So does a refresh of the list, which follows a remote prune, a
Restore or a Free. Wait for the current project's list to load before selecting
branches or worktrees to delete.

**Notes** is a separate project tool for scratch text. Its editor becomes
available after the project's notes load; a failed read offers **Retry**.
Typing saves after a short pause, and switching projects flushes pending
typing to its original project. Saves for the same project run in order;
returning to it waits for the latest save to finish. A save failure keeps the
current text visible so you can retry editing before leaving the tool.

### Let an agent set up a Mesh

An agent can read the repository and propose the settings that suit it: Build
and Run commands, custom commands, the worktree setup command and variables
that keep parallel worktrees from sharing ports, the starting branch, the
worktree directory, the pre-spawn pool size and the Circuit run capacity.
Start it from any of these:

- **Run the setup agent when the mesh is ready** in the **New mesh** dialog. It
  uses the default provider chosen there, or the first installed agent that can
  take a prompt when that one cannot run it. If you hide the dialog while a clone
  runs, the agent still starts when the clone finishes, without taking you away
  from what you are doing. The box is unavailable until an agent CLI is installed.
- **Set up this Mesh with an agent** on the canvas of a Mesh that has no
  agents yet, including a Mesh you have just added. It uses the Mesh's
  default agent, or another installed agent when that one is not installed.
- **Project Settings → General → Agent setup**. The arrow beside the button
  offers the usual agent, Launch Configuration and login choices. Run it again
  later to check a Mesh that is partly set up or whose project has changed.
- The built-in **Set up this Mesh for Buildmesh** prompt in **Prompts**,
  including **Customise for this launch**. A saved copy of the prompt starts
  an ordinary agent without setup access.

The agent never changes a setting itself, and asking it in its terminal to
apply the changes does not apply them: it is instructed to point you to Agent
setup. When it saves a proposal, a strip above its terminal shows how many
changes are waiting to be applied, with a **Review changes** button that opens
Agent setup for that Mesh beside the agent. The strip goes once the proposal
is applied or dismissed.

**Agent setup** lists each proposed change with the current value, the proposed value and the
agent's reason. Clear the boxes for changes you do not want, then choose
**Apply** to write the rest, or **Reject selected** or **Dismiss proposal** to
discard them. A change that can no longer be applied, for example a worktree
directory in another environment or a path with a control character in it, says
why and cannot be selected. A newer
proposal from another setup run replaces the pending one. Apply and Dismiss act
only on the proposal you are looking at: if a newer one arrived meanwhile,
nothing changes and Agent setup shows the newer proposal instead.

The agent may also suggest changes to the project itself, such as making a
port that is written into a config file read an environment variable. It asks
before editing project files, and its edits stay in its checkout for you to
review.

The agent also checks whether other agents can read the project's Claude
context. If `AGENTS.md`, `.agents/skills` or the `.gitignore` rules for agent
runtime files are missing, it says so and offers to open a pull request that adds
them: the first two as Git links to `CLAUDE.md` and `.claude/skills`, so there is
one copy to maintain. Opening the pull request needs `gh` to be signed in. On
Windows without Developer Mode, Git checks such links out as small text files
that hold the target path. Treat these files as code: review the pull request
before merging, and never put secrets in them.

The setup agent's access ends when you delete or archive it, after 24 hours,
or when Buildmesh restarts. It can read this Mesh's settings and propose
changes; it cannot see other Meshes or agents. The access works with agents
that do not use MCP servers, through plain HTTP requests, and does not need the
Coordinator API to be turned on. An agent running in WSL sends those requests
with Windows `curl.exe`, because Linux `curl` in WSL cannot reach Buildmesh on
Windows under WSL's default networking.

## Reuse prompts when spawning agents

Open **Prompts** from the tool picker or search for **Open Prompts**. The
**Choose a prompt…** shortcut in a project's spawn menu opens the same Probe
with that Mesh selected. The canvas spawn dialog offers the same shortcut.
You can also choose **Prompts** from a Mesh's right-click menu.

Search by title or prompt text. Expand a row to read the complete prompt, or
use its spawn button immediately. The button shows the target
Mesh's default agent icon and starts that agent; hover or focus it to reveal
the agent's name. The adjacent arrow offers the usual agent,
Launch Configuration and login choices. Every launch creates a fresh agent using the
Mesh's spawn settings: Worktree Nodes start from its configured base ref; Root
Nodes use its folder. The **Spawn in** selector identifies the launch target.
The focused agent's checkout, changes and conversation are never inherited.
Plain Terminal cannot receive an initial prompt. If it is your default, choose
an agent from the arrow menu.

Choose **New prompt**, enter a title and prompt, then **Save prompt**. The row's
**Actions** menu offers **Copy prompt**, **Duplicate** and, for your saved
prompts, **Edit saved prompt** and **Delete prompt** with confirmation. Built-ins remain unchanged.
Saved prompts are shared across Meshes in this Buildmesh profile and survive
restarts. You can browse and create prompts without a selected Mesh. With one
Mesh, it becomes the launch target automatically; with several, Prompts reuses
your last-used prompt launch Mesh if it still exists. Change **Spawn in** to
choose another destination without leaving **All Nodes** or **Pinned**. Selecting
a Mesh in the sidebar or focusing another agent updates the launch target.
If no target is set, clicking a prompt's spawn button asks you to choose a Mesh
and then starts the agent there. Launching requires a Mesh and an installed or
configured agent that accepts an initial prompt.

For a single-use variation, expand the row and choose **Customise for this
launch**. Choose the target Mesh at the top of its dialog. It never saves your
changes to the library. Closing either editor asks before discarding edits. Save and
launch failures retain the draft for retry.

Prompt text is sent as written, without placeholder substitution. The
issue and pull request templates under **Settings → Prompts** remain separate.
The Probe stays open after spawning and offers **View agent**. If creating the
node fails, correct the error in the launch dialog and try again. If the node
was created but launch failed, **Retry launch** sends your current prompt to
that same node with its original configuration. Keep the dialog open to retain
any unsaved prompt edits for this retry.

### Prompts in the Android app

Open **Capture** and tap **Saved prompts**, or choose **Prompts** from a mesh's
**⋯** button. The list holds the same saved prompts as the desktop, then the
built-ins. **Set up this Mesh for Buildmesh** is missing because only the desktop
can start it.

- **Start an agent:** choose the mesh in **Spawn in**, then tap the prompt's
  start button for the default agent, or the arrow beside it for another agent,
  configuration or login. The new agent opens. A prompt longer than 16,000 bytes
  has to be started from the desktop.
- **Change it for one launch:** open the prompt's actions button and choose
  **Customise in Capture**. The saved prompt stays as it is.
- **Save a prompt:** tap **New prompt**, or write your task in **Capture** and
  tap **Save as prompt**. The actions button also has **Duplicate**, and
  **Edit saved prompt** and **Delete prompt** for your own prompts.

Prompts you save on the phone are kept on the desktop, so saving needs a connection and
appears on the desktop at once. If a save fails, the text stays in the dialog
so you can try again. If the phone says changing prompts requires an updated
desktop app, update Buildmesh on the desktop.

## Launch Configurations

Use **Settings → Launch Configurations** to name the recipes you launch (the
list is collapsed; open it with **Show launch configurations**). Choose
a harness, native authentication or a provider, then a model and supported
effort. Open **Model** and type in **Search models** to filter catalogue choices by
name or model ID. Use the arrow keys and Enter to pick a result. Generic
providers retain manual model entry. The same editor opens from **New configuration**
in a harness's spawn submenu. Add credentials in **Providers** first: enabled,
keyed providers can be selected even before a pairing exists. New pairings collect
their endpoint in the editor and are saved together with the configuration;
cancelling creates neither. **Advanced Provider Routes** edits existing shared
endpoints and model-tier overrides; **Providers** owns credentials and billing.
While a configuration is saving, the editor shows progress and keeps its fields
disabled. In the spawn menu, the status changes from **Saving configuration…**
to **Refreshing availability…** while provider availability is fetched. A failed
save shows an error and leaves the draft available to retry.

Saved recipes are searchable in the Command Omnibar's spawn scope (`/` or `+`);
choosing one opens the shared spawn dialog with that recipe ready to confirm.

The raw inputs sit behind an **Advanced options** disclosure that starts closed
for a new configuration and opens on its own when the configuration already
carries one. It holds the extra arguments passed to the harness command line
as given, and the **Custom model** field that a **Custom model…** selection
needs; the disclosure stays open while that required field is in use, so the
value a save depends on stays on screen. The endpoint, the model choices and
**Verify provider and model** stay outside it.

Model choices belong to the selected provider and API surface; **Custom model**
allows a model not yet in the catalogue when the editor is using the ordinary
or fallback controls. Effort choices are restricted to documented
provider/model and harness support. Native Claude Code, Codex, OpenCode 2 and
Antigravity can list models and their effort choices. Grok and Command Code can
list models and keep their usual effort controls. Freebuff has no model or
effort control in Buildmesh; pick inside Freebuff with `/model`. Claude Code, Grok and Command
Code also offer **Custom model** for IDs outside the list.
The editor preserves an unlisted model saved in an existing configuration.
For a Codex configuration with a pinned Harness Login, discovery uses that
login's home. Otherwise it uses the runtime default. Discovery is
installation-specific, is cached briefly, and falls back to the ordinary
harness controls if the command is unavailable or fails. The ordinary controls
also remain usable while discovery is still running, so saving then records
the visible fallback values rather than waiting for the probe. Devin is not part of
that discovery because its CLI model list is the global catalogue rather than
the account-filtered selection; enter an exact effort-qualified Devin model
manually when your account offers it. MiniMax
M3 through Codex offers `none` (thinking off) and `high` (thinking on), not
graded reasoning depth. MiniMax through Claude Code has no documented graded
effort selector; use the harness's thinking toggle.
See MiniMax's [Codex guide](https://platform.minimax.io/docs/token-plan/codex) and
[Claude Code guide](https://platform.minimax.io/docs/token-plan/claude-code).
Model identifiers and argument formats vary by harness, provider, and account;
see [Supported model strings](research/supported-model-strings.md) for current
examples and each harness's live model-list command or picker.

For **MiniMax Code**, enter the model reference from mcode's `/model` picker
as `provider/model` (or `provider/model#variant`) in the configuration's
**Model** field. The selected model applies to fresh and resumed sessions
without changing mcode's global model default. Buildmesh accepts ASCII letters,
digits, `.`, `_` and `-` in each identifier, plus mcode's `custom_provider:`
provider prefix for your own endpoints (for example,
`custom_provider:local/MiniMax-M3`); other characters are rejected
when saving or launching so Windows command parsing cannot alter the reference.
Leave the field blank to inherit MiniMax Code's **Model** from
**Settings → Launch Configurations**, in the **Agent Harness defaults** section,
then mcode's own default. Previously stored MiniMax Code model defaults now take
effect too; replace or clear invalid defaults in that section.
The interactive flag was verified on native Windows with `mcode.cmd 0.6.5`;
macOS, Linux and WSL are unverified. Buildmesh does not gate this flag by CLI
version: older installations without interactive `--model` will reject a launch
with a model. Update the executable Buildmesh launches or clear both model fields;
see [MiniMax Code model troubleshooting](troubleshooting.md#minimax-code-rejects-a-configured-model).
MiniMax Code has no configurable effort control. See the [MiniMax CLI model reference docs](https://agent.minimax.io/docs/cli/features#model-references).

Adding or enabling a known provider creates compatible routes; configurations
are only the recipes you save, so each harness submenu starts with none.
**Clone** creates an independent recipe from the one you click. **Settings →
Launch Configurations** offers it on each saved configuration, and a harness's
spawn submenu offers it beside **Edit**. The editor opens pre-filled from the
recipe you cloned, with a `copy` suffix on the name, so you only change what
differs — a different effort level, a different model version. Saving stores a
separate configuration and leaves the original untouched. Deleted configurations
are not recreated automatically. In the desktop spawn menu, choose a harness
directly for its defaults or open its configurations submenu for a named recipe,
including provider routes such as MiniMax via Claude Code. Mobile groups the same
recipes under each harness.
Unavailable entries explain whether a harness, key, route, or verification needs
attention. Codex proxy routes still require verification for their exact model
and runtime before launch. Use **Verify provider and model** in the configuration
editor; it sends a small tool-call request using the stored credential without
saving the draft. Changing the model or endpoint requires verification again.

Explicit launch overrides win over the selected recipe, followed by Mesh and
application defaults for native authentication. Proxied configurations instead
use the provider route's model default; native harness model and effort defaults
do not cross into them. New nodes retain a secret-free snapshot: changing or
deleting a recipe does not change existing or archived nodes. Resume reads the
current credential for the saved account; restore a missing key in **Providers**.
Changing credentials or the Codex installation can require route verification
again. Regenerate with a different recipe deliberately replaces the snapshot.

Mobile exposes the same choices and **Manage Launch Configurations** in the
new-node picker. Background auto-naming and Circuit classification accept
host-native configurations whose harness supports one-shot background inference:
Claude Code, Codex, OpenCode, Kimi Code, Grok Code, Antigravity, Command Code,
MiniMax Code, and Devin. Claude Code also accepts configured provider routes; the
other background runners use the harness's native authentication. Saved model and
effort settings apply where the harness supports those controls. Configurations
with extra CLI arguments cannot run background inference. Unsupported choices
show the missing requirement in the settings picker and are rejected by the
backend. Usage remains attached to the account, not each recipe.

Auto-naming describes the initial task from the agent's saved conversation, using
user requests and assistant text rather than terminal spinners or command output.
It can name a short request after the first turn. If no supported conversation
is readable yet, the generated name stays and naming retries on a later turn.
Harnesses without a transcript reader keep their generated names; you can rename
any node manually. Existing task names are preserved, including names generated
by earlier versions; rename those manually if they are misleading.

A proposed hyphenated name longer than five words is shortened to its first
five words rather than refused, and an over-long name is also trimmed at 50
characters between words. A dot between alphanumerics inside a word of a
hyphenated name is kept, so a version reads naturally, while other punctuation
inside a word is dropped rather than refusing the name. A reply written as
plain words instead of a hyphenated name is accepted only when it runs three
to five words and, once it has been lowercased, contains nothing but letters,
digits or hyphens and begins with a letter: anything shorter or longer,
containing other characters, or too long for a 50-character name, is refused
rather than trimmed into a name. A refused name leaves the node with its
generated name, and naming retries on a later turn.

If the selected configuration cannot be resolved, auto-naming retries on a later
turn after you repair it. On Windows, Claude Code background work also checks
the standard native and npm install locations when the app's PATH is stale.

## Use more than one Codex login

If you have more than one ChatGPT subscription, you can sign Codex in to each
one and choose which to launch with.

1. Open **Settings → Launch Configurations → Codex logins**, type a name (for example
   `Work`) and choose **Add login**. Buildmesh creates a separate Codex folder
   for it under `~/.codex-accounts/` and copies your current Codex settings
   (`config.toml`) into it once.
2. Choose **Sign in**. Your browser opens on whichever ChatGPT account it is
   already signed in to, so switch accounts there first, or open the link shown
   under the login in a private window. The login shows its email and plan once
   the sign-in finishes. If two logins turn out to be the same ChatGPT account,
   Buildmesh says so; sign one of them in again with the other account. If a
   sign-in fails or times out, its error stays under the login until you
   choose **Dismiss** or start another sign-in.

With more than one login, hovering **Codex** in a sidebar or canvas spawn menu
shows a login submenu. Click a login to spawn Codex with it, or open the login's
submenu to pick a Launch Configuration. The node keeps that login when it
resumes. To make a configuration always use one login, choose it under
**Login** in the Launch Configuration editor; that configuration then appears
only under its own login. Leave it on **Login picked in the spawn menu** to undo
the pin. Spawns from the Issues and Pull Requests tabs, archived-node resume and
the phone use the configuration's pin, or the default login.

The **Usage** tab shows one Codex meter per login, each labelled with its name
and email.

Logins apply to native Windows launches. A Mesh opened from a WSL path keeps
the WSL Codex login, and a launch that asks for another login there is refused
with a message rather than running on the wrong account. Buildmesh removes
inherited `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_KEY` and
`CODEX_ACCESS_TOKEN` variables from native Codex processes so an inherited
shell variable is not treated as the selected login or paired credential.

To remove a login, choose **Remove**. Configurations pinned to it fall back to
the login picked in the spawn menu. Its folder stays on disk, so adding a login
with the same name later reuses its sign-in; delete the folder yourself to
discard it.

## Use more than one MiniMax Code login

If you have more than one MiniMax account, you can sign MiniMax Code in to each
one and run agents on both at the same time.

1. Open **Settings → Launch Configurations → MiniMax Code logins**, type a name
   (for example `Work`) and choose **Add login**. Buildmesh creates a separate
   MiniMax folder for it under `~/.minimax-accounts/` and copies your global
   `AGENTS.md` into it once. It does not copy `config.yaml` or `mcp.json`, because
   those can hold your other account's API keys. Set up custom providers and MCP
   servers again in the new login if you need them.
2. Choose **Sign in**. Your browser opens on whichever MiniMax account it is
   already signed in to, so switch accounts there first, or open the link shown
   under the login in a private window. MiniMax Code decides whether to use the
   Global or the China site.

With more than one login, hovering **MiniMax Code** in a spawn menu shows a login
submenu. Choosing a login, pinning one in a Launch Configuration, resuming and
removing work as they do for [Codex logins](#use-more-than-one-codex-login).

To use another account alongside the ones you have, add another login; the
existing logins stay signed in. **Switch account** is for replacing the account in
one login. It signs that login out first, so agents running on it lose access
until you finish signing in, and Buildmesh asks before it continues. Agents on
your other logins are not affected.

MiniMax Code does not record an email or plan, so a login shows only its name and
whether it is signed in. A login that uses only an API key shows as not signed
in.

With more than one login, the **Usage** tab shows one MiniMax meter per signed-in
login, labelled with its name. The **Default** meter then replaces the one for
your MiniMax API key, which stays, labelled **API key**, while the default login
has no current usage to show. Buildmesh never renews a sign-in itself, so a login you have
not used for a while shows its last known usage, or says its sign-in has expired
when there is none. Start MiniMax Code with that login to renew it.

Logins apply to native launches. A Mesh opened from a WSL path keeps the WSL
MiniMax login, and a launch that asks for another login there is refused. When an
additional login is used, Buildmesh removes inherited `MINIMAX_API_KEY`,
`MINIMAX_CN_API_KEY` and `MAVIS_ACCESS_TOKEN` variables from the process.

## Settings that matter

Open **Settings** for app-wide defaults. A Mesh's **Project Settings** override
the app-wide value when both exist.

Tab and Shift+Tab stay within the visible pane. If you try to close with
unsaved edits, focus moves to **Keep editing**; only **Discard changes**
abandons the edits.

The selected Settings tab is the tablist's single Tab stop. Up/Down wrap
through tabs, and Home/End choose the first/last tab. Tab then enters the
selected panel. Switching tabs preserves unsaved edits.

Some fields — the Worktree directory, the Circuit agent pool size, harness
defaults and the probe spawn prompts — save as soon as you leave them, either
by moving to the next control or by switching to another Settings tab. Those
fields do not save behind your back while you are trying to leave Settings:
pressing **Escape**, closing with the **×**, or clicking outside the Settings
panel keeps the edit uncommitted and asks instead. **Keep editing** returns
to the field you were in with the edit still there; **Discard changes** closes
Settings without saving it.

Default, classifier, reviewer and naming choices load independently of live
CLI and WSL probes. Routes awaiting runtime verification explain that state
and remain unavailable until verified. Failed checks keep a **Retry** action;
defaults stay disabled if preferences failed to load, so a failed read cannot
overwrite saved choices.

## Get help and report a problem

Open **Help & Support** from the title bar's **More** menu, from **Settings →
General → Help & Support**, or from the command palette by searching `help`,
`user guide`, `troubleshooting` or `report bug`. Escape closes it and returns
focus to the control that opened it.

- **User guide** and **Troubleshooting** open the documentation in your default
  browser.
- **Keyboard shortcuts** opens the cheatsheet (`?` from the canvas).
- **Diagnostic summary** previews the text before you copy it: app version,
  profile, OS/runtime and the data and log file locations. It reads only those
  fields, so keys, tokens, prompts, repository contents and raw terminal output
  are left out. If reading the version or locations fails, the summary shows an
  unavailable fallback and the documentation links stay usable.
- **Report a problem** opens GitHub's [bug report template](../.github/ISSUE_TEMPLATE/bug.md)
  in your browser with that bounded summary prefilled for you to review.
  Buildmesh only opens the prefilled form; you review and create the issue on
  GitHub.
- **Security issue?** Report it privately through
  [GitHub Security Advisories](https://github.com/alondero/buildmesh/security/advisories/new),
  not a public issue. See [`SECURITY.md`](../SECURITY.md).

## See how many more agents your machine can run

**Machine Load** shows how much CPU and memory the machine is using, which
project is using it, and how many more agents like the ones you run would
fit. Use it to decide whether to start another agent, or to find the agent
whose build is slowing everything down. Open it from the inspector's grid button
or the command palette (search for "machine", "cpu" or "memory").

- **The answer comes first.** "Room for about 3 more agents" is worked out
  from the busiest moments in the window, not the average: spare CPU is
  measured at the 95th percentile of the machine's use, spare memory at the
  lowest available memory, and 10% of each is kept in reserve. A typical agent
  is the average of your agents' own busiest moments, and an agent counts its
  builds, test runs and dev servers. A typical agent is never counted as less
  than 0.05 cores and 64 MiB, and the count stops at 99. The line under the
  answer says whether CPU or memory runs out first. The note after it is a
  reminder: an agent that works harder than yours did needs more.
- **CPU and Memory bars** split what is in use now: each Mesh in its own
  colour, Buildmesh itself, the WSL virtual machine (hatched, Windows only),
  and other apps. The empty part is free. CPU is counted in cores, so
  "4.8 / 16 cores" means about five cores are busy. Point at the figure for
  the window's 95th percentile (CPU) or peak (memory).
- **History** shows the machine against Buildmesh and its agents over the
  window you choose: **5 min**, **15 min** or **1 hour**. Point at it, or
  focus it and press Left/Right, to read a moment. A gap means no sample was
  taken then, for example while Buildmesh was closed.
- **Meshes** lists each Mesh that ran agents in the window, busiest first,
  with its current and peak use; point at the peak line for the average.
  Select a Mesh to see its live
  agents. A Mesh keeps the load of agents that finished during the window.

Machine Load is light on purpose: Buildmesh takes one sample every 10 seconds
in the background and every 2 seconds only while the view is open and the
window is visible. The note at the bottom says how long each sample takes,
which is usually a millisecond or two. To turn sampling off, start Buildmesh
with the environment variable `BUILDMESH_MACHINE_LOAD=0`.

Limits to know:

- **Agents in WSL.** Windows sees the WSL virtual machine as one process, so an
  agent that runs inside it shows **in WSL VM** and its own figures stay small;
  its work appears in the **WSL VM** part of the bars. The headroom estimate
  shares the VM's load among the agents running in it.
- **Memory is resident memory.** A shared library counts in every process that
  loads it, so the per-agent memory figures can add up to more than the
  machine's total in use.
- **The estimate needs history.** For the first minute the status reads
  **Measuring**, and the estimate is marked as early. With no agents in the
  window it shows spare capacity instead of a count.

## See how many tokens each agent and Mesh has used

**Token Use** shows how many tokens each agent in the selected Mesh has used,
and the Mesh's total, so you can tell which agent is using the most. Open it
from the inspector's grid button or the command palette (search for "tokens"
or "context"). Choose **24 h**, **7 days** or **30 days** at the top.

- **The Mesh total comes first**, with requests, input, output, cache read and
  cache write, and how much of it subagents used.
- **Agents** lists the Mesh's active agents, the largest first, with its own
  figures, its number of sessions and how full its context window is. An agent
  you deleted stays in the list, marked **(removed)**, while its usage is in
  the period. An agent you archived leaves the list; reopen it to see its
  figures here again.
- **Circuit runs** lists the Mesh's recent runs that used tokens, newest
  first: the tokens its agents used between the run's start and its end, its
  state and how many agents took part. Runs that share an agent each count
  that agent's tokens.
- **An agent with no figures says why** instead of showing zero: its tool does
  not record token counts, it has not started a session, or its session file
  is missing or cannot be read. It is not counted in the total.

The same figures for one agent, over seven days, are in the card that opens
when you rest the pointer on the agent in the sidebar, and in its **⋯** menu
above the action rows. Select **Mesh** in the menu to open Token Use.

These are the counts the agent's own session files record. They are not your
plan's remaining allowance and not what you are billed: for those, use
**Usage**. The Usage view does not show Token Use figures.

Limits to know:

- **Claude Code and Codex only.** Other agent tools do not record token counts
  in a form Buildmesh can read yet.
- **Kept for 30 days.** Older requests are removed.
- **Counted from the session files on this computer.** An agent resumed under a
  new session keeps its earlier sessions' usage. A session whose files were
  deleted before Buildmesh read them is not counted.
- **Read when you look.** Buildmesh reads new lines from the session files
  when you open Token Use, an agent's card or its menu, and every 30 seconds
  while Token Use is open, so the first view of a long session can take a
  moment.

## Diagnose a slow hub

Some of the data that explains a slow or stuck hub only exists inside the
window: the compositor's work, the running animations, the heap. Buildmesh
can open a **DevTools port** for it — a Chrome DevTools Protocol endpoint on
`127.0.0.1` that a diagnostic tool reads. It is **off by default**.

Turn it on in **Settings → General → Diagnostics**: type a port (1024 to
65535, for example `9222`) and leave the field to save it. The port is read
when the window is created, so **restart Buildmesh** before it opens.

While the port is open, Buildmesh shows a mark in the title bar; hover it for
the notice, or click it to open Settings:
any program on this computer can attach to the window and drive it. Chromium
binds the endpoint to `127.0.0.1`, so the port is not reachable from the
network — but "any local program" is a real widening, which is why the port
is opt-in and says so while it is on. To close it again, clear the field and
restart Buildmesh.

With the port open, a diagnostic capture can be taken from the running app
— the command and the contents of the bundle are in
[Diagnostics and captures](development/diagnostics.md). **Take the capture
before you reload the app**: a reload clears the state the capture is about.

## When Buildmesh cannot read your settings

If `preferences.json` is damaged, empty, truncated, or holds a field this
version does not understand, Settings opens with a warning panel instead of
silently showing defaults. Nothing is lost at that point: Buildmesh leaves
the file exactly as it found it and refuses to write over it, so your
provider accounts, provider pairings, harness defaults, and Autopilot
settings are still on disk, and your API keys are still in Windows Credential
Manager. Settings controls stay disabled until
you choose one of three actions:

- **Restore last-known-good** puts back the settings Buildmesh last saved
  successfully. A copy of the unreadable file is kept either way. Offered
  only when such a backup exists; it is a plain file named
  `preferences.json.bak` next to `preferences.json`.
- **Open file location** opens the folder in Explorer or Finder, so you can
  copy the file somewhere safe or repair it in a text editor. Restart
  Buildmesh afterwards — Settings re-checks the file each time it opens, so
  a repaired file is picked up without touching anything else.
- **Reset to defaults…** replaces the file with defaults. It asks for
  confirmation first and names what is lost, and it also keeps a copy of the
  unreadable file (named `preferences.json.corrupt-<timestamp>`) in the same
  folder.

The most common cause is an interrupted write — a crash or a full disk during
a save. A file written by a *newer* Buildmesh can also fail to load if that
version changed the type of a field; **Restore last-known-good** is the right
answer there too.

| Settings area | Use it for |
|---|---|
| General | Appearance (theme, interface text size, text density and window zoom), quit confirmation, and the default worktree directory |
| Providers | Routing defaults, plus a compact expandable row per provider account for its API key and billing mode |
| Launch Configurations | Spawn menu order, per-harness model, effort and permission defaults, advanced provider routes, and (behind a **Show launch configurations** toggle) named recipes |
| Autopilot | The global Circuit agent pool size |
| Prompts | The Probe spawn prompts for Issues and Pull Requests |
| Remote Access | LAN/VPN exposure, the Coordinator Read API, certificate management, and paired-device revocation |
| Data & Diagnostics | Snapshots, integrity checks, export and restore, and the data folder location |

**Interface text size** (Settings → General → Appearance) enlarges the text
Buildmesh draws outside a terminal — the sidebar, the Probe, the title bar and
dialogs — without the rest of the layout growing with it. 100% is the size the
app ships with; drag the slider right in 5% steps to read the app at up to
150%, and **Reset** returns to 100%. The choice is saved per machine and is
already applied on the next launch, without a flash of the smaller size.
Terminals keep their own size: use the title bar's **Zoom** control or
`Ctrl + +` / `Ctrl + -`.

**Text density** (Settings → General → Appearance) picks how large Buildmesh
draws its *functional labels* — the names of your tasks and agents, action
labels, form labels and tab labels. **Comfortable** (the default) draws them
at 13px, the size the interface reads at. **Compact** draws them at 11px
if you want the denser presentation. Supporting metadata (timestamps, helper
text) follows one step down either way, and terminals are unaffected. Compact is
a ladder, not a copy of the presentation Buildmesh had before this setting
existed: before the roles existed every surface chose its own size, so some
labels grow in Compact (the ones that used to be micro-sized) and some shrink
(the Settings chrome, which used to be drawn at the interface size). What is
guaranteed is the ladder itself — 11px labels, with metadata and microcopy at
the 10px floor. Every size is a whole pixel, so text keeps an even weight. The choice is saved per machine and is already applied on
the next launch. To go back, pick **Comfortable**: it applies immediately and
leaves nothing behind.

**Window zoom** (Settings → General → Appearance) is how to read the app at
200%. The interface text size stops at 150% because past that the dense chrome
starts clipping instead of reflowing, and several terminals share one window;
the window zoom is the platform's own zoom, so the chrome, the labels and the
content all grow together and nothing is cut off. It scales the whole window,
so it is not a text setting — the interface text size and the terminal's own
font size are both left alone (the terminal's glyphs do get bigger on
screen, because everything does, which means fewer columns and rows fit).
Pick 100%–200% in 25% steps; the choice is saved per machine and is re-applied
on the next launch. To go back, pick **100%**. At every launch Buildmesh puts
the window at your saved zoom (or at 100%), so a zoom set outside the app does
not survive a restart.

Two things to know about the window zoom:

- `Ctrl + +` / `Ctrl + -` / `Ctrl + 0` change the **terminal** font size, not
  the window. That shortcut is the terminal's own, and it is why the
  platform's built-in zoom hotkeys are not switched on — set the window zoom
  from Settings instead.
- The window zoom needs the native desktop app. It is not available in the
  mobile app or on Android, and Settings says so if the platform cannot apply
  it. A zoom the platform refuses leaves the window at its previous size —
  the control shows the size the window really is, not the one you asked for.

The window zoom scales everything, including the layout, so it needs room. At
200% a window that is 1280px wide shows a 640px-wide layout — narrower than
Buildmesh's own minimum, so the title bar's search box is squeezed out of reach
(press `Ctrl + K` instead, which still reaches nodes, Meshes and commands; terminal text size stays in the More menu). Widen the window before choosing 200%: 1800px is enough to keep the
full layout, which a maximised window on a 1920px display gives you.

**Probe spawn prompts** (Settings → Prompts) customise the initial prompt
for agents spawned from the Probe's GitHub Issues and Pull Requests tabs.
Every agent harness except Freebuff can take one: a plain Terminal has no
agent, and Freebuff only takes prompts you type. A harness without a startup
prompt option (Kimi Code, Perch)
starts normally — DeepSeek Harness instead starts its web UI, so paste the
prompt there — and Buildmesh types the prompt into its terminal and presses
Enter once its screen has finished drawing. If you start typing in that
terminal first, Buildmesh leaves the prompt to you. If the Mesh default is a
Terminal or Freebuff, the Issues tab shows an error toast; pick another harness
from the spawn menu.
The built-in templates appear as editable text, so you can adjust their wording
directly. Changes save when you leave the editor. Click a placeholder button to
insert it at the cursor or replace selected text; each button explains its value
with an example, including for screen readers. Before an editor has been focused,
clicking a placeholder appends it to the prompt; after focusing, insertion uses
the last cursor position or selection. Expand **Example prompt** for a live
preview using fictional GitHub item #42 in `octocat/hello-world`.

Both templates offer `{{number}}`, `{{url}}`, `{{owner}}`, and `{{repo}}`.
The Issues template additionally offers `{{title}}` and `{{title_suffix}}`
(the latter renders " — title", or nothing when the title is blank).
The PR template additionally offers `{{policy}}`, which inserts Buildmesh's
shared review instructions. The example prompt shows the full policy text that
an agent receives. Clear a template and leave the editor, or use
**Reset to default** (also available while editing unsaved defaults), to restore the built-in
wording in the editor. Writes to each prompt are saved in order, including resets;
edits made during a pending save remain available for the next save.

**Sandbox agent processes** is an experimental, developer-only option and is
not part of a normal install. The toggle only appears if Buildmesh was started
with `BUILDMESH_SANDBOX=1`; without it the setting is saved but ignored, and
agents run unconfined. If you do enable it, the guarantee depends on the launch
target:

- **macOS** — Seatbelt confines the agent to its own worktree and denies the
  rest, home credentials included. If that sandbox cannot be set up, the spawn
  fails with an error instead of running the agent unconfined.
- **Windows** — a restricted token. It restricts the process, but it does
  **not** confine filesystem reads or writes, so treat it as no file
  protection.
- **Linux** — no sandbox backend exists; the toggle does nothing.
- **WSL / cross-runtime** — a host sandbox cannot contain a guest process, so
  the toggle does not apply.

It is an OS process boundary, not a VM or a promise that the agent cannot send
data over the network. Read
[Agent sandboxing](../README.md#agent-sandboxing-security-experimental) before
enabling it for untrusted prompts.

## Harness permission modes

Buildmesh starts the agent CLI you installed — it does not re-implement that
CLI's approvals. Each harness decides for itself when to ask before acting,
and Buildmesh passes the harness's own flag through unchanged. What acts is
the agent; Buildmesh only facilitates the launch.

Per harness, **Settings → Launch Configurations → Agent Harness defaults** offers a
**Permission mode**: the harness's auto/unattended mode (its own flag) or
prompt mode (launch the CLI bare so it asks the way a human-launched session
would). The select names the harness default in the harness's own words, and
a harness with nothing to set (such as Terminal) has no card. The Spawn Menu
does not repeat the mode. Changing the setting changes the
arguments of the next spawn; existing meshes keep today's unattended behavior
until you change it — unattended runs, including Autopilot Circuits, need the
auto mode because there is nobody to answer a prompt.

| Harness | Unattended flag | Prompt mode |
|---|---|---|
| Claude Code | `--dangerously-skip-permissions` | Asks |
| Antigravity | `--dangerously-skip-permissions` | Asks |
| Codex | `--ask-for-approval never` | CLI default (asks); sandbox and hook trust unchanged |
| Cursor | `--force` | Asks |
| OpenCode | `--auto` | Asks; an external-directory deny is configured; see the [runtime caveats](troubleshooting.md#opencode-does-not-start-or-report-attention) |
| Command Code | `--yolo` | Asks |
| Meta Muse | `--disable-approval --disable-sandbox` | Asks (its own OS sandbox stays on) |
| Perch | `--permission take_the_wheel` | Asks |
| Devin | `--permission-mode dangerous --respect-workspace-trust false` | Asks |
| MiniMax Code | Full Access (`permissionMode: bypassPermissions`, pinned in its config) | Not offered — always Full Access |
| Kimi Code, Grok Code, Cline, DeepSeek Harness, Freebuff, Claude Cloud, Terminal | No permission flag | Each runs with its own defaults |

Three things this is not:

- **Not the sandbox.** The per-Mesh **Sandbox** toggle confines the agent
  process at the OS level; the permission mode only controls whether the
  harness asks first. They compose: a sandboxed agent can still run prompts
  off, and a prompting agent can still run unsandboxed.
- **Not the attention hooks.** The [Attention hooks Buildmesh installs on disk](#attention-hooks-buildmesh-installs-on-disk)
  report lifecycle events back to Buildmesh; they never approve anything.
- **Not a Buildmesh allow-list.** Nothing you pick here grants the agent
  abilities its own CLI would refuse; it only selects which of the harness's
  own approval postures to launch with.

## Claude Code display mode

Buildmesh launches Claude Code in its **fullscreen** renderer by default
(`--settings {"tui":"fullscreen"}`). Claude Code then owns the whole terminal
screen and keeps its own transcript, so each line appears once. While it runs,
scroll with the mouse wheel or Page Up / Page Down, and jump to the start or
the latest message with Ctrl+Home / Ctrl+End. Claude Code also handles the
mouse: dragging selects text inside Claude Code and copies it when you
release. On Windows, hold Shift while dragging to use the terminal's own
selection instead.

The other choice is **Inline** (`--settings {"tui":"default"}`), Claude Code's
renderer that draws into the terminal's scrollback. On Windows that renderer
redraws by blanking only the visible rows, so long turns, resizes and
compaction can leave earlier copies of the screen above it, and scrolling up
shows the same text repeated.

To choose, open **Settings → Launch Configurations → Agent Harness defaults**
and, on the card labelled **Claude**, change the display-mode select (it reads
*harness default (Fullscreen (tui: fullscreen))*) to **Inline (tui: default)**;
the select saves when you leave it. The setting overrides the
`tui` value in your own `~/.claude/settings.json` for nodes Buildmesh starts,
and takes effect the next time a node launches or resumes, including nodes
started from a saved Launch Configuration. **Reset** on the card returns to
Fullscreen. `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1` or `CLAUDE_CODE_NO_FLICKER=0`
in the environment Buildmesh starts Claude Code with still selects Claude
Code's inline renderer, whatever this setting says. Only Claude Code has this setting; other harnesses keep their own
renderers.

## Build and Run

Configure **Build command** and **Run command** in Project Settings, or choose a
detected project preset. Optional Root Build and Root Run commands execute from
the Mesh root; leaving them blank falls back to the ordinary commands. If you
choose Build or Run on a node before its command is set, the panel says so and
**Manage commands** opens the right page of Project Settings; choose Build or
Run again once the command is saved. Build and Run use separate utility
processes from agent processes and do not survive an app restart.

The Mesh sidebar context menu offers **Open terminal at mesh root** at any time,
plus **Build** and **Run** when the effective root commands are configured. These
actions create a fresh Terminal node at the Mesh root even when the Mesh normally
uses worktrees. Project Settings can also hold up to ten custom one-line commands;
each appears in the menu in creation order and opens the same kind of interactive
terminal with that command submitted, unless it is a
[web page](#open-web-pages-in-buildmesh). Command output and exit status stay in the
terminal. Choose **Manage commands…** from the menu to edit the list.

## Keep agent windows off your screen

On Windows, an app, game or browser that an agent starts normally opens in front
of whatever you are doing. The first time an agent's own window does
that, the node asks whether to
keep these windows in the background. Press **Keep in background**, and restart
any agent that is already running. The same switch is **Settings → General →
Behaviour → Keep agent windows in the background**. It is off until you choose it.

Agent windows then open on a second, hidden Windows desktop. They cannot take
focus, appear on your screen or end another program's fullscreen. They run as
ordinary programs with your normal graphics driver. There is no virtual machine.

**To see what an agent has open**, press the **windows** pill in the node's title
bar. It shows a live picture. To use the app yourself, press **Run on my screen**,
which starts the project's **Run** command on your desktop. Build, Run and Terminal
panes, and plain terminal nodes, always open windows normally.

**When an agent opens a page in your browser**, such as a sign-in page, a local HTML
file or a PDF, it waits in a strip on the node. Press **Open page** to open it. Nothing opens until you do.

**Agents can see their own windows.** Claude Code, and Codex running natively on
Windows, are told how when they start. This adds a short note to their instructions.
Buildmesh leaves the note out if your Codex configuration or launch arguments already
set instructions of that kind. For other agents, press **Tell the agent how to look**
in the windows pill. Each agent can list and capture only its own windows.

While the setting is on, Windows Console Host is your default terminal. Windows
Terminal would otherwise show each new console an agent opens. Turning the setting
off restores your earlier choice, unless you have changed it since.

| Limit | What to do |
|---|---|
| A sign-in window that is not a web page, such as a Windows password prompt, can be seen in the live picture but not clicked | Sign in from a plain terminal node |
| An agent can still start your everyday browser without a page. While that runs, clicking your browser does nothing | Close the agent, then open the browser. Agents are told to use a separate profile |
| Direct3D 9 apps, and older Direct3D 11 apps, show a blank picture | Press **Run on my screen**. Agents can use the app's or engine's own screenshot |
| Chrome, Edge and Electron apps show a blank picture unless they start with `--disable-features=CalculateNativeWinOcclusion` | Agents are told to add it. Playwright's own screenshots do not need it |
| WebView2 apps, such as Tauri apps, do not start if Buildmesh runs as administrator | Start Buildmesh normally |
| Exclusive fullscreen is refused | Run the game windowed or borderless |
| Scripts that capture the screen or simulate the physical mouse and keyboard fail | Use the agent's window pictures, window messages or in-app automation |
| Microsoft Store apps and Linux windows from WSL may still appear. Windows apps started by a WSL agent have not been tested | No workaround in Buildmesh |

To undo it, turn the setting off and restart the agent.

## Open web pages in Buildmesh

A node can show a web page in a **Browser** tab beside its agent. Open one from
the node's build menu (the wrench) with **Browser**, then type an address in
the bar:

- a web address, such as `https://example.com` or `example.com`
- a local server, such as `localhost:3000`
- an HTML file, relative to the node's working directory, such as
  `docs/index.html`

The bar also has Back, Forward, Reload and **Open in system browser**. Each
node has one Browser tab. A link that would open a new window replaces the
page; use Back to return. Close the tab with its **×**. The address is kept
across restarts and loads again when you select the tab.

**Links.** Settings → General → Behaviour → **Open links in** chooses where
web links in terminals and panels go. **System browser** is the default.
**Buildmesh** opens links from a node's terminal or pull request menu on that
node, and any other link on the active node. With no active node, the system
browser is used. Links in dialogs use the system browser, and so do sign-in
links Buildmesh recognises, such as OAuth and device-code addresses.

**Commands.** A custom mesh command can be a web address or an HTML file in
the Mesh folder instead of a shell command, for example
`http://localhost:3000` or `docs/index.html`. The whole command must be the
address, and a file path cannot contain spaces. Choosing it opens a node
that holds only the page, with no terminal; choosing it again returns to that
node. Close the node to close the page. This does not depend on **Open links
in**.

Pages use the web engine built into your system: Chromium (WebView2) on
Windows and Safari's engine on macOS. They keep their own sign-ins, separate
from your usual browser. A page hides while a menu or dialog is open over it.
On macOS it also hides under a tooltip.
While you are typing in a page, Buildmesh shortcuts go to the page; click
anywhere else in Buildmesh to use them again.

## Remote access

Remote access is optional and off by default.

1. Open **Settings → Remote Access** and enable **Expose to LAN / VPN**
   (hover its section's info icon for the self-signed TLS details), or choose **Enable remote access** from the Remote Access
   dialog. The setting applies immediately.
2. On Android, install the app first: open the **Android app** tab of the
   Remote Access modal and scan its QR code with the phone. It downloads the
   APK that matches this desktop: a release desktop links the APK from its own
   GitHub release, and a development build of Buildmesh links the latest
   development APK built from `main`. Allow the browser to install apps when
   Android asks. Installing a newer APK over an existing copy keeps its
   pairing.
3. Pair the phone from the **Connect** tab. In the Android app, choose **Scan
   pairing QR** and scan it; the app trusts this computer's certificate as it
   pairs. The one-time invitation expires after five minutes.
4. To use Buildmesh in a phone browser instead (and always on iPhone), first
   install and trust Buildmesh's root certificate from the **Android cert** or
   **iOS cert** tab, then scan the **Connect** QR with the camera. A
   self-signed certificate warning is expected until the root is trusted.
5. Manage paired phones under **Authorized Devices**. Revoking a device closes
   its active connections and requires a new pairing.

A phone that has a saved device token recovers on its own if it loses its
session cookie: the app re-establishes the session and retries what you were
doing, so the screen stays where it was. A phone without one — which includes
any phone paired by scanning a QR code, because pairing hands the browser a
cookie and nothing else — is shown the pairing screen instead. Pairing again is
always required after you revoke a device or clear the browser's site data.

A paired phone also stops being authorized on its own after **90 days without
use**. Buildmesh then removes it from **Authorized Devices** and closes any
connection it still holds, so a phone you have not used in months cannot stay
a live administrator credential. A phone you are still using keeps its place:
any request from it counts as use, so the entry only disappears once the phone
has genuinely been gone. If a phone that you still own is removed this way,
pair it again with a fresh QR code from **Settings → Remote Access**.

The loopback listener stays plain HTTP for local agent hooks. LAN/VPN interfaces
use HTTPS/WSS. The status panel lists the interfaces that are actually exposed;
an enabled toggle with no exposed interface is not a usable phone connection.
The Remote Access dialog distinguishes disabled access from a connection
failure and offers a retry with the actual TLS/interface status. Its header
stays visible while expanded certificate instructions scroll below it.
Do not share QR codes, pairing invitations, cookies, certificates, or logs.

### Using Buildmesh on your phone

The native Android app supports Android 8.0 and later. Download
`Buildmesh_<version>_android.apk` from the
[GitHub release](https://github.com/alondero/buildmesh/releases) beside the
Windows installers and sideload it (you will need to allow installs from your
browser), or [build the APK yourself](development/android.md#build-and-install).
Open **Buildmesh**, choose **Scan pairing QR**, and scan
the desktop's Remote Access Connect QR. Then select **Pair with desktop**.
Rotating the phone before you pair keeps the scanned code in the form.
The app verifies and stores the desktop certificate privately; it does not
require the browser's system certificate installation. On older desktops,
paste the full pairing URL and the **Root CA SHA-256** fingerprint shown in
the desktop's Certificate section. See
[Android build and installation](development/android.md).

In Android **Capture**, tap the microphone in **What should the agent do?**
to speak your task. Android's speech input dialog adds the transcript to your
saved draft. You can edit it before choosing **Start agent**, and cancel speech
input to keep the draft as it was. Availability and offline support depend on
your phone's speech provider, which may use an online service. If speech input
is unavailable, type your task or use your keyboard's microphone. Both phone
clients also offer **Saved prompts**: the browser fills the prompt from the
desktop's library, and Android opens the library itself
([Prompts in the Android app](#prompts-in-the-android-app)). The browser's **Dictate** control uses the browser's speech
recognition when available. A **Jump** search on both clients finds meshes,
issues, pull requests and agents.

**Settings** on either phone client sets **Appearance** (System, Light or
Dark), **Text size** (100%–150% in 10% steps) and **Reduce motion**, and keeps
those display preferences on the device across restarts. The browser Settings
screen also shows the paired desktop, lets the browser revoke itself or forget
the desktop, switch to another desktop address without clearing this site's
data, and choose whether an open browser page shows a notification when an
agent needs you.

Android provides native meshes and agents, agent replies, task capture, issues,
archive resume, changes and diffs. Pull an Android list down to refresh it:
Issues, Archive, Changes, Pull requests and Usage re-read on the gesture, and
the refresh button in the app bar reloads the screen you are on. The mesh
**Pull requests** screen switches between open and closed pull requests; closed
ones are read-only. A failed read offers **Retry** at the top of the list, so
recovering does not depend on scrolling. Its terminal takes keyboard input.
**Esc**, **Tab**, the arrows, **Enter** and **Ctrl+C** sit under it for one tap.
**Shift** and **Ctrl** there apply to the next key and then drop: **Shift**
then **←** or **→** moves to a Codex question, **Shift** then **Tab** cycles
the agent's mode, and **Ctrl** then **J** starts a new line without sending. Tapping the
same modifier again cancels it. The terminal reconnects when the app returns
to the foreground. In either phone client, tap a terminal URL or hyperlink
to open it in your phone's browser;
drag to scroll without opening links.
**Create PR** on a mesh uses that mesh's current branch; ask an
agent to open a worktree PR from its terminal. **Settings → Forget this
desktop** removes this phone's saved session. Revoke the device on the desktop
to remove its authorization. Certificate resets require fresh pairing.

The Android bottom bar moves between **Agents**, **Relay**, **Capture** and
**Usage**. Everything else is a step inside one of them, and Back takes you up
one step. **Settings** is the gear on the Agents screen.

Android **Agents** counts the agents that need you, the ones running, and all
of them; tap a count to show only those. Agents that need you come first, with
the reply the desktop would offer, then each mesh with its agents. The **+**
beside a mesh name starts a task with its default agent; the arrow beside it
offers other launch configurations, and **⋮** holds **Channel**, **Pull
requests**, **Issues** and **Archive**. Hold an agent to open its terminal or
changes, copy its branch name, or close it. Back returns to the list as you
left it.

On a tablet, an unfolded foldable or a phone held sideways, the bar becomes a
rail and a list of your meshes stands beside the agents. Choose a mesh to see
only its agents, or **All meshes** to see everything. Where there is room for
both, an agent you open keeps the list beside it. Rotating or folding the phone
keeps your place, your text and the terminal's connection.

In an Android terminal, **⋮** at the top right copies the terminal's text,
changes its text size and reconnects it.

To start a task from another Android app, share text or a link and choose **New
Buildmesh agent**. It is added to your draft in **Capture**; nothing starts
until you tap **Start agent**.

Status reporting warnings mean the agent's activity may be out of date; inspect
its terminal to check.

**Capture** saves an idea draft on this phone as you type. Choose a mesh and
an available agent (your choices are remembered on this phone), then select **Start working on this**. The idea becomes
the new agent's initial prompt. Saved launch configurations are available;
only agents supporting initial prompts are offered. Desktop uses the same rule
for a prompted new node, a handover, and an issue or pull-request spawn. A failed launch retains
the draft. If the connection drops during launch, check the mesh's agents before retrying:
the desktop may have accepted the request. Drafts are local to the browser,
are not a desktop backlog, and disappear when site data is cleared.

In the phone's browser, the home screen is **Agents**. The strip at the top
counts the agents that need you, the ones running, and all of them; tap a count
to show only those, and tap it again to show everything. Agents that need you
are listed first, then each mesh under its colour. **New agent** on a mesh
starts a task there, and the **⋯** button beside it holds a blank node, pull
requests, issues and the archive. The bottom bar moves between **Agents**,
**Capture** and **Usage**.

Tapping an agent opens its detail screen, with current status, a **Right now**
summary of what it is doing ([see what an agent is doing](#see-what-an-agent-is-doing)), base reference,
**Review changes**, **Open terminal**, **Start review…**, and a reply field
that stays at the bottom of the screen. Replies send text
and Enter to an agent whose status is **Ready** or **Needs attention**,
or that asks for an answer or permission; delivery confirmation means the text
reached the terminal, not that the agent completed the request. Inspect the
agent's actual request before answering it. Longer replies belong in the
terminal. Changes still supports file diffs and pull request creation. The
request and unsent reply remain available while you inspect changes or the
terminal. Back returns through the screen you came from.

An agent that exited or was stopped is normally **Idle**, and no process is left
to read a reply. The reply field is then off and names the way on.
**Resume agent** continues the same conversation; **Restart agent** starts a new
one when there is no saved conversation. A plain terminal, or a tool that
Buildmesh cannot resume, has neither button on the phone: open it on the
desktop, which starts it again.

A Circuit step can set an agent to Idle while it is still running. The reply
field then stays on and a reply reaches the agent; **Resume agent** or
**Restart agent** changes nothing.

The terminal of an agent without a process takes no input. It says **This
agent's process is not running.** and offers **Resume agent** or **Restart
agent**, or sends you to the desktop. Until a starting agent has a process, it
says **This agent's process is not running yet.** A text you wrote in
**Compose** stays there, and you can send it once the notice is gone. Leaving
the terminal screen discards it. The phone learns of an ended process a moment
later, usually within five seconds, and text sent before that is lost.

A Circuit can leave an agent at **PR opened**, **Running** or **Needs
attention** without a process. The notice then names no way on. To start such an
agent, open its **Agent node actions** menu on the desktop and choose
**Regenerate**, then **Current**. For a **Running** agent the desktop asks
first, because of the status: confirm with **Regenerate**.

**Settings → Background notifications** makes the phone tell you when an
agent needs you while the app is closed. Turn it on once; the phone then keeps
a connection to the desktop and posts one notification per agent that asks a
question or requests permission. Tapping the notification opens that agent,
and the notification clears as soon as the agent is answered — including when
you answer it on the desktop. The phone shows a persistent "Watching for
agents" notification for as long as this is on; turning it off stops the
connection and clears the notifications.

The **Coordinator Read API** is a separate, read-only surface for an external
coordinator. It is off by default and uses its own capability-scoped token; it
is not the phone pairing credential. Use your own authenticated tunnel for
access outside the local machine or trusted LAN.

## Data, backup, and restore

Buildmesh stores Meshes, Agent Nodes, Circuits, and preferences locally. See the
README's
[data-location table](../README.md#data-location-logs-backup-uninstall) for
profile paths and logs. There is no automatic cloud backup.

**Settings → Data & Diagnostics** is the supported way to back up, check, and
restore that state. It has three parts.

### Check your stored state

**Run quick check** is a fast structural check. **Run full check** is the
thorough version, for when the quick one is not enough. Both only report — a
failed check never repairs or deletes anything. If a check fails, your data is
still on disk and a restore is still available.

### Back up

Buildmesh keeps the **newest 3 snapshots** in the `snapshots\` folder inside
your data directory, and takes one **automatically before it upgrades your
stored data**. So a schema upgrade is always reversible, without you doing
anything.

**Create snapshot** takes one on demand. Snapshots contain everything,
including your credentials, and are readable only by your Windows account.

**Export a copy…** writes a single `.bmsnap` file somewhere you choose — for
moving to another machine, or for attaching to a bug report. Leave
*Leave credentials out of the export* ticked (the default) and the file
contains no:

- provider API keys or account credentials
- the remote-access root token, coordinator tokens, or paired-device sessions
- the LAN HTTPS certificate or its private key
- terminal scrollback and agent transcripts (never part of stored state)
- the OpenCode and Antigravity sign-in tokens held in Windows Credential Manager

Untick it only when you are moving to a machine you control and want your keys
to come with you. (Provider API keys live in Windows Credential Manager, not in
the settings file; an export with this ticked off copies them in, and the new
machine moves them into its own Credential Manager the first time it starts.) There is deliberately **no** option to export the LAN
certificate's private key — a file containing it would let its holder
impersonate the HTTPS identity your paired devices already trust.

### Restore

1. **Choose a file…** and read what Buildmesh found in it. Nothing changes yet.
2. **Restore this state** stages it. Buildmesh first saves your current state
   as a snapshot, so the restore is undoable.
3. **Restart Buildmesh.** The restore is applied during startup, before any
   database connection or background worker exists.

If a file is corrupt, truncated, edited, or from a newer Buildmesh than the one
you are running, it is rejected outright and your current data is left exactly
as it was. If a restore is staged and you change your mind, **Cancel the
staged restore** in the same pane.

**Restoring a redacted export** brings back your Meshes, Agent Nodes, Circuits,
and preferences — but no credentials. After the restart you re-enter your
provider API keys, Buildmesh mints a **new** remote-access token, and paired
devices need to sign in again.

**Data folder location** shows your data directory, and **Open data folder**
opens it in Explorer or Finder.

On macOS the stable profile is `~/Library/Application Support/com.alond.buildmesh/`;
its main log is `logs/buildmesh.log`. Use **Open data folder** to open the exact
location for the running profile. Provider credentials saved by Buildmesh on
macOS are in `preferences.json`, so include that file only in a private backup
and never attach it to a support report.

### Uninstall

To remove the app *and* all its data, uninstall from
*Windows Settings → Apps → Installed apps → Buildmesh → Uninstall*, **then**
delete the profile directory. The uninstaller removes the binary and registry
entries but not the data dir, so the two steps matter if you want a clean
slate. Export first if you want to keep anything.
