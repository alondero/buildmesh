# 77. Android follows the phone's light/dark appearance

Status: accepted (2026-12-19)

## Context

The Android client originally rendered the dark palette whatever the phone's
system appearance was set to (issue #2614). The desktop and browser mobile
clients already re-pointed their tokens for a light theme, and DESIGN.md listed
light values for the shared palette tokens, so an Android phone in light mode
was the one surface that ignored the setting. That matters most when a phone is
used outdoors in daylight.

## Decision

- **Android follows the phone's appearance by default.** `DisplayPreferences`
  stores `ThemeChoice.System` unless the person chooses Light or Dark, and
  `BuildmeshTheme` resolves it with `isSystemInDarkTheme()` and `isLightTheme`.
- **The light render is a re-point of the same tokens.** `LightMeshColors` sits
  beside `DarkMeshColors`, `colourScheme` builds `lightColorScheme()` or
  `darkColorScheme()` from the active palette, `MeshColors` delegates to it,
  and `LocalLightTheme` moves the bundled terminal theme with it. Both palettes
  keep their token values in `Theme.kt` mirroring `src/App.css`.
- **System bars follow the selected light or dark appearance.** `MainActivity`
  chooses the initial transparent `SystemBarStyle.light` or `.dark` from the
  saved choice and the phone's night mode, and `BuildmeshTheme` re-applies it
  with the matching status- and navigation-bar icon appearance whenever the
  active appearance changes. The `values` and `values-night` launch resources
  follow the phone's night mode before Compose starts.
- **The light palette is gated like the other themes.** `tests/unit/android-token-mirror.test.ts`
  keeps both Android palettes equal to the desktop tokens and recomputes their
  WCAG AA text, selection and filled-action contrast; `ThemeBrandingTest`
  renders both schemes on a device and checks the Material roles, navigation
  surface pixels and system-bar appearance.

## Considered alternatives

- **Keep Android dark-only and document it.** Rejected: the palette and terminal
  theme already had light values, and forcing dark on a phone in light mode was
  the issue's cost.
- **Invent an Android-only light palette.** Rejected: a second token source
  would drift from the desktop and mobile stylesheets. The shared contrast
  tests are meaningful only while the values are the same.
- **Only switch Compose content, leaving the system bars dark.** Rejected:
  light status-bar icons become unreadable over the light background, and the
  navigation bar would disagree with the app surface.

## Consequences

- A new colour token must be added to both `Theme.kt` palettes and pass the
  contrast gates, just as it must be added to both desktop and mobile theme
  blocks.
- The launch-window resources follow the phone's night mode; an explicit
  in-app Light or Dark override takes effect on the first Compose frame.
- The user-facing controls and values are documented in
  [DESIGN.md](../../DESIGN.md#typography) and
  [docs/development/android.md](../development/android.md#screens-and-ownership).
