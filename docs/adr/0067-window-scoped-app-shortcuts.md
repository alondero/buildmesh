# 67. App shortcuts are scoped to the window, never registered OS-wide

Status: accepted (2026-12-08).

## Context

Buildmesh's app shortcuts (Ctrl+T new agent, Ctrl+Shift+K/P omnibar, Ctrl+.,
Alt+G, Ctrl+Alt+G, Ctrl+Alt+Arrow, Ctrl+F) were registered with Tauri's
global-shortcut plugin. That registers an OS-wide hotkey (`RegisterHotKey` on
Windows), which was chosen because xterm.js handles the keys a focused terminal
receives. To keep the hotkeys from leaking into other applications, a hook
registered them on window focus and unregistered them on blur.

The unregister step depended on Tauri's window focus event, which a window that
hosts one WebView2 derives from the web view's own focus events. In practice the
focus-lost event did not arrive. With Buildmesh behind another application, a
`RegisterHotKey` probe found Ctrl+T, Ctrl+Shift+K, Alt+G and Ctrl+F still held
by Buildmesh. Windows delivers a registered hotkey to the registering process
*instead of* the foreground application, so Ctrl+T in Chrome spawned a Buildmesh
agent instead of opening a browser tab. Inside the window the same registration
also took keys a focused text input should have received.

## Decision

App shortcuts are matched inside the window. `useWindowShortcuts` listens for
`keydown` on `window` in the capture phase, which runs before any element's
handler (xterm.js included), and matches the existing accelerator strings
against `KeyboardEvent.code` with an exact modifier set. A matched chord is
cancelled and stopped unless the dispatcher reports `blocked-focus`, in which
case the focused input keeps the keystroke. Autorepeat reaches only throttled
actions, which keeps the previous one-action-per-press behaviour of the
`MOD_NOREPEAT` hotkeys.

The global-shortcut plugin, its npm package and its capability permissions
are removed. Buildmesh registers no OS-wide hotkey. A future feature that
genuinely needs one (a "summon Buildmesh" key, like Windows Terminal's opt-in
quake-mode hotkey) is a separate, opt-in setting with its own record, not a
way to make app shortcuts reach past xterm.js.

## Alternatives

- **Keep OS hotkeys and fix focus tracking** (poll `isFocused`, track the
  foreground window natively). Rejected: it still swallows the key in other
  applications for however long detection lags, and it still takes keys away
  from focused text inputs inside Buildmesh.
- **Route chords through xterm.js's `attachCustomKeyEventHandler`.** That
  covers only terminals. The capture-phase listener covers any focused
  element in the document, terminals included, with one mechanism.

Comparable desktop applications behave the same way. VS Code (also xterm.js in
a web view) dispatches its keybindings from the window and tells the terminal
which keys to skip; Windows Terminal and browsers keep their shortcuts to their
own windows; Electron documents `globalShortcut` as being for shortcuts that
must work while the application lacks keyboard focus.

## Consequences

- Shortcuts fire only while the Buildmesh window has keyboard focus.
- Focus-guarded chords typed into a text input now reach that input instead of
  being dropped.
- `tests/unit/no-os-wide-hotkeys.test.ts` keeps the plugin out of the npm
  manifest, Cargo manifest, plugin setup, capabilities and frontend imports.
- Developer guide: [Window shortcut dispatch](../development/windows.md#window-shortcut-dispatch-issue-2240).
