# 81. Browser tabs embed the OS webview through wry

Status: accepted (2026-12-21)

## Context

People open links agents print, local development servers and HTML files in
the repository while they work. Leaving Buildmesh for each one breaks the view
of the node the page belongs to. The page has to render as it would in a
browser, and the installer must not grow by a bundled Chromium.

## Decision

A node can own one **Browser tab**. The page is a native child webview of the
main window, created with `wry`, the library Tauri already links for the main
window. On Windows that is WebView2, which is Chromium; on macOS it is
WKWebView. No browser engine is added to the installer.

- **Pages have no Buildmesh IPC.** The webview is built by `wry` directly, so
  Tauri's bridge, invoke key and commands are never injected into a page. No
  capability covers it. Navigation is limited to `http`, `https`, `file`,
  `about`, `data` and `blob`.
- **Pages keep their own profile.** On Windows and Linux, cookies and storage live in
  `browser/` under the local app-data directory, apart from the app's own.
- **The DOM decides placement.** The pane measures its viewport and sends it
  as fractions of the window. The backend multiplies by the window's physical
  size. The pane sends them again when that size changes, including when the
  window moves to a display with different scaling.
- **The page yields to the interface.** A native view paints above the DOM.
  When a menu, dialog or other cover meets the pane, the page is hidden. When
  something small sits over its lower half, such as a toast, the page ends
  above it. A tooltip is cut out of the page's window region on Windows, so
  hovering does not blank the page; on macOS and Linux the page still hides.
- **One page per node.** A link that asks for a new window opens in the same
  tab; Back returns.
- **Pages get browser defaults, not app defaults.** No clipboard permission is
  granted in advance, media does not start by itself, and SmartScreen stays on
  for WebView2. `window.close()` does nothing, because it would leave the tab
  without a page. A `file:` page opens only from Buildmesh or from
  another `file:` page, or when the tab already opened that file, so that
  Back works.
- **Recognised sign-in links stay in the system browser**, where the person is
  already signed in. Links count when their path or query looks like OAuth or
  a device-code page.

## Alternatives

**An `<iframe>`** was rejected: GitHub and most sites that need a login refuse
to be framed, and the page would share the app's origin model.

**Tauri's multi-webview API** was rejected. It needs the `unstable` feature,
it injects the IPC bridge into every page, and once a window holds a second
webview `get_webview_window("main")` returns nothing, which diagnostics and
the caption overlay depend on.

**A separate browser window** was rejected: it cannot be a tab beside the
agent, which is the request.

**Bundling Chromium (CEF)** was rejected: it adds well over 100 MB and its
own security update duty.

## Consequences

- While the page has keyboard focus, keys go to the page. App shortcuts work
  again after clicking anywhere in Buildmesh.
- Clicking inside a page does not make its card the active node.
- A page briefly disappears while a menu is open over it.
- Rendering on macOS is Safari's engine.
- `wry` must stay on the version `tauri-runtime-wry` uses, or two copies link.
- Linux has no release build. There the page needs X11; under Wayland the pane
  shows an error and keeps **Open in system browser**.

See the [Browser tabs](../development/browser-tabs.md) contract and the
[user guide](../user-guide.md#open-web-pages-in-buildmesh).
