# Grok terminal paste

Native Windows Grok can treat a multiline terminal paste as incremental input
even when Buildmesh sends the entire payload in one bracketed write. Desktop
clipboard actions now send Ctrl+V (`0x16`) to Grok so its native clipboard reader
inserts the content together. This does not press Enter, modify the clipboard,
or change programmatic prompt injection.

## Investigation (2026-09-29)

The installed Grok CLI initially reported 1.0.41 and automatically updated to
1.0.44 during investigation. The final comparison used 1.0.44
(`5b807183dd79`) with its updater disabled, and the same Microsoft ConPTY
1.24.260710001 runtime bundled by Buildmesh, with flags `0x2 | 0x4`.

A scratch Win32 probe launched the interactive CLI with a 140-by-35 console,
waited for startup, and staged synthetic diagnostic text without submitting it.
One `WriteFile` containing bracketed text still populated the composer
incrementally. CR versus LF did not restore a single paste. Encoding delimiters
as Win32 input events also failed and exposed literal delimiter text. The live
probe reproduced loss of an atomic paste, but not the reported hundreds of
separate paste chips on this CLI version.

Sending Ctrl+V with 100 lines (17 KB) on the desktop clipboard produced one
`[Pasted: 17 KB]` block with a preview of the first and last lines and
`(94 more lines)`. The probe preserved and restored the clipboard formats and
terminated its own CLI process. No diagnostic prompt was submitted.

Microsoft documents the underlying console limitation in
[terminal issue 18094](https://github.com/microsoft/terminal/issues/18094):
bracketed-paste delimiters are filtered when virtual-terminal input is disabled.
This is consistent with the observed Windows input behavior; the probe did not
inspect Grok's private console-reader implementation. Grok's installed keyboard
guide documents its native clipboard command and the Windows terminal's normal
interception of Ctrl+V.

## Scope and regression coverage

Only local Windows Grok clipboard gestures use native paste. WSL and non-Windows
hosts retain xterm paste; mobile retains its websocket text path. File-drop and
programmatic pastes retain their supplied text instead of reading unrelated
desktop clipboard content. Failed native delivery reports the error without
replaying text through another route.

Unit coverage exercises the registry's actual shortcut callback, shared
clipboard method, platform/harness selection, and clipboard fallback. Browser
coverage exercises real xterm keyboard, context-menu, and DOM paste handling
against mock IPC; it does not prove backend or CLI behavior.

The before/after screenshots under `docs/pr-screenshots/grok-paste/` replay the
captured live Grok console output in xterm at the original 140-by-35 dimensions.
They show the CLI comparison, not a running Buildmesh backend. The after replay
asserts the rendered buffer contains one complete paste marker and the
100-line preview. The before capture shows the stream still populating the
composer after 30 seconds.

## Programmatic pastes: line endings (2026-10-10)

"Handover to node" and other backend injection reach Grok as a bracketed paste,
not a clipboard gesture, so the Ctrl+V route above never applied to them. A
handover into Grok split into one message per line.

A scratch ConPTY probe (140-by-35, flags `0x2 | 0x4`, run on both the inbox host
and Buildmesh's bundled 1.24.260710001 runtime with identical results) wrote a
12-line synthetic paste inside `ESC[200~ … ESC[201~` to Grok 1.0.50 and read the
rendered composer. Only the line endings differed:

| Line endings in the paste | Result |
| --- | --- |
| LF | Every line lands in the composer, newlines dropped, lines glued together. |
| CRLF | Line 1 is submitted, Grok replies, the remaining lines queue as separate messages. |
| CR | One composer draft with every newline intact; a later Enter queues it as one message (`+11 lines`), also while Grok is mid-turn. |

xterm.js joins a selection with `\r\n` on Windows, and `handover_to_agent`
forwarded `getSelection()` unchanged, which is the CRLF row. Circuit prompts are
LF, the glued row. The frontend's own paste never hit this because xterm.js
rewrites every line break to CR before it emits a paste.

This differs from the 2026-09-29 note that CR versus LF did not restore a single
paste: that comparison watched the composer fill incrementally, this one compares
the finished composer and what was submitted.

The fix is the adapter capability `paste_requires_cr_newlines`
(`AgentProvider`), true for Grok and Codex, applied by
`circuit::delivery::PreparedPrompt::prepare`.
On Windows (and Windows-hosted WSL instances), ConPTY key-event translation causes
LF to drop newlines and CRLF to submit prematurely; across all platforms (Windows,
macOS, Linux), manual user pastes in xterm.js rewrite newlines to CR by default
(`replace(/\r?\n/g, "\r")`), so delivering CR mirrors xterm.js's standard paste behavior.
The Unix basis is inferred from this manual-paste behavior and has not yet been directly
probed on native Linux or macOS PTYs. Circuit prompt dispatches (turns, continuations, and nudges)
and terminal handovers go through this preparation. The coordinator's `AgentDriver::send_prompt`
is single-line by contract and bypasses staged delivery. Other harnesses keep their line endings
as given; any prompt containing CR or LF is treated as multiline, bracketed by
`injection_payload`, and subject to non-generic paste gates.

### Codex 0.162.1, same probe (fixed in #2199)

Running the same scratch ConPTY probe (140-by-35, flags `0x2 | 0x4`, bundled 1.24.260710001
runtime writing a 12-line bracketed paste inside `\x1b[200~ … \x1b[201~`) to Codex 0.162.1:

| Line endings in the paste | Result in Codex composer |
| --- | --- |
| LF | Every line lands in the composer, newlines dropped (lines glued together). |
| CRLF | Composer draft preserves multiline layout across all lines. |
| CR | Composer draft preserves multiline layout across all lines. |

Nothing was submitted in any run. LF dropped the newlines (lines glued together);
CRLF and CR both kept the lines. Before #2199 a Windows handover into a standalone
Codex node (outside any circuit) was the one preserved case: it bypassed the
split-marker gate and kept the CRLF a selection arrives with. `PreparedPrompt::prepare`
resolves the adapter from the database row for *every* node it can identify, not only
circuit-piloted ones, so the new policy normalizes those endings to CR as well —
preserved by the same evidence, but now by the same mechanism rather than by accident
of the path taken. Only a node absent from the database keeps its text as given (the
best-effort arm in `prepare`).

Codex now opts into `paste_requires_cr_newlines`, and the split-marker gate keeps
two texts apart instead of reusing one. `codex_sanitized_text` is the **payload**:
control-stripped, with the line endings `prepare` resolved, so the PTY receives CR.
`codex_composer_text` is the **proof**: the same text with CRLF and bare CR collapsed
to LF, which is exactly what Codex's `apply_paste` holds and counts. Because the
composer normalizes before counting, `[Pasted Content N chars]` is identical for
LF, CRLF and CR payloads, so the CR payload moves no byte of the gate's proof — this
answers the issue's question directly: Codex needs no custom burst-boundary handling,
only CR line endings on the wire.

Regressions pin both halves: `codex_circuit_multiline_delivery_stages_cr_and_never_bare_lf`
asserts the literal staged bytes for LF, CRLF and CR input, and
`codex_split_marker_count_is_identical_for_cr_crlf_and_lf_payloads` asserts one count
and one marker match across all three. Both run in CI; they pin the byte stream and the
proof, which is all the fix depends on.

The live ConPTY probe that produced the table above was a scratch harness and was
not checked in. It is now checked in as an `#[ignore]`d test (below), re-recorded
against the versions installed on 2026-12-14
([#2290](https://github.com/alondero/buildmesh/issues/2290)).

#### Re-recorded with the checked-in probe (2026-12-14)

The probe is `paste_line_endings_survive_a_bracketed_paste_on_conpty` in
`src-tauri/src/pty/conpty_tests.rs`. It launches the CLI on native ConPTY at
140-by-35 with the bundled 1.24.260710001 runtime (flags `0x2 | 0x4` via
`portable-pty`), waits for first output and then a completed quiet window,
stages one 12-line bracketed paste, never sends Enter, and kills the CLI. Run
it from the repository root:

```powershell
Set-Location src-tauri
$env:CODEX_PASTE_PROBE_HARNESS = 'grok'   # other harness; results differ per CLI (omit for codex)
cargo test --lib paste_line_endings -- --ignored --nocapture
```

`CODEX_PASTE_PROBE_HARNESS` must name a native executable: an npm-installed
Codex is a `.cmd` shim on `PATH`, which `CreateProcessW` cannot run, so point
it at the vendor `codex.exe` under
`%APPDATA%\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\`.
Setting `CODEX_PASTE_PROBE_TRANSCRIPT_DIR` also writes each raw transcript
there as `<harness>-<ending>.bin`. Only the rendered screen is read — exactly
what a user sees — never a CLI's internals.

**Codex 0.177.3** (six probe runs, 2026-12-14). Two rows differ from the
0.162.1 table above; CR does not:

| Line endings in the paste | Result in Codex composer (0.177.3) |
| --- | --- |
| LF | Preserved 12/12 in five steady-state runs; glued 0/12 in one slow-start run (see fidelity note). Startup-state-dependent on this version. |
| CRLF | 11/12 in all six runs. Line 1 never appears on screen or anywhere in the transcript; lines 2–12 are preserved, each on its own row with a blank row between them. No submitted-message echo of line 1 is rendered. |
| CR | One composer draft with every newline intact, 12/12 in all six runs. |

Nothing was submitted by the probe in any run. The CRLF change matters for
reading the old table, not for production: Buildmesh stages CR for Codex, and
CR preserved every line in every observed run on both versions. The steady-state
LF result on 0.177.3 must not be read as "LF is now safe": 0.162.1 glued LF, and
one 0.177.3 slow-start run glued it too. CR remains the only ending preserved
in every run recorded.

**Grok 1.0.92 could not be re-recorded.** The installed binary is current, but
its local auth file is empty, so a probe launch renders the browser sign-in
screen (`Approve in your browser to finish signing in`) instead of a composer.
The probe classifies all 12 lines absent for every ending and fails with an
authentication diagnosis rather than a line-ending result — an auth wall is not
evidence about line endings. The Grok table above (1.0.50, including the CRLF
row: line 1 submitted, the rest queued as separate messages) therefore stands
as recorded on 2026-10-10, unconfirmed and uncorrected for 1.0.92. Sign Grok
in, then re-run the probe above to refresh it.

#### Probe fidelity limits (measured, not assumed)

- **Replay vs an independent emulator.** The same Codex transcripts were
  replayed through `pyte`, a mature terminal emulator, offline. Probe-line
  classifications agreed exactly (latest run: LF 12 preserved, CRLF 11 with
  line 1 absent, CR 12), and the token rows coincide. Remaining differences
  are outside the composer tokens (below).
- **Modelled:** absolute/relative cursor motion, erase in line/display,
  carriage return/newline/backspace, wrapping with a deferred right-margin
  wrap, scrolling regions (`CSI r`) with reverse index (`ESC M`), save/restore
  cursor, OSC consumption, and the alternate screen (`CSI ?1049h`, which Codex
  enters at startup). The probe prints any sequence it does not apply; the
  Codex 0.177.3 and Grok sign-in transcripts contained none beyond SGR,
  answered queries, and private-mode toggles, which draw nothing by design.
- **Not modelled:** insert/delete lines or characters (`CSI L/M/P/@`), scroll
  up/down (`CSI S/T`), erase characters (`CSI X`), character repeat (`CSI b`),
  insert mode, tab stops, and wide characters — the replay counts every
  character as one cell, so emoji-width glyphs in banners (for example the
  sparkle in Codex's update box) can shift those rows. Composer tokens are
  ASCII and Codex addresses them absolutely, which is why the token rows still
  agreed with `pyte`; a transcript using the unmodelled operations above would
  be reported in the probe's per-run inventory rather than silently trusted.
- **Terminal queries must be answered.** Before drawing, Codex 0.177.3 and
  Grok both emit `CSI 1t`, `CSI 6n` and `CSI c` and wait; ConPTY forwards the
  queries to the master instead of answering them, so a read-only probe
  records a 27-byte transcript and an empty screen. The probe answers from
  its replayed cursor (cursor position, device attributes, window size),
  including queries split across read chunks; unit tests pin this.
- **Readiness is quiet-after-first-output, and that is not foolproof.** One
  0.177.3 LF run glued (418 synchronized frames arrived before the paste,
  versus ~51 in steady-state runs): the paste was staged after a completed
  quiet window, but the CLI was still in an unusually long animated startup.
  The probe prints every replayed screen so a human re-recording can spot
  that case; its automated assertion covers CR only, which held in all runs.
- **Checker rule (decided stricter).** A line counts as preserved only if it
  is the sole probe token on its rendered row and that row carries no other
  word characters besides composer framing (borders, a prompt glyph).
  The earlier rule — the token appears as a word anywhere — also
  credited a token surviving inside unrelated text, which proves its
  characters survived a repaint, not its newline. Trade-off: a future
  composer that numbers its draft lines would be undercounted by the strict
  rule; the printed screens remain the fallback record.
- **Only CR is asserted, still.** LF and CRLF are printed with a per-line
  classification (preserved / shared-or-embedded / glued / absent) but not
  asserted, because they differ per CLI — and, as the 0.177.3 LF/CRLF rows
  show, per CLI version and startup state too.
