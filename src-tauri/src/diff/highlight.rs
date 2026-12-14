//! Syntax highlighting and the HTML escaping rules for the diff view.
//!
//! The diff view injects server-rendered strings with
//! `dangerouslySetInnerHTML` (`src/components/Diff/Diff.tsx`) and the CSP is
//! `null` (#830), so **every** arm that yields HTML must escape the text
//! itself (#2152). syntect escapes its own success output, so only the
//! fallback arms need escaping here — but they need it.
//!
//! The themes and the syntax set are process-wide and loaded once: they are
//! the expensive half of a highlight. A diff of a busy worktree runs one
//! per-line pass per hunk; the legacy whole-hunk strings are a test-only
//! seam and stay empty in production (issue #2726).

use crate::models::DiffLine;
use once_cell::sync::Lazy;
use std::sync::atomic::AtomicBool;
use syntect::highlighting::ThemeSet;
#[cfg(test)] // allow-test-in-production: whole-string highlighting is the legacy test seam.
use syntect::html::highlighted_html_for_string;
use syntect::parsing::SyntaxSet;

#[cfg(test)]
#[path = "highlight_tests.rs"]
mod tests;

static SYNTAX_SET: Lazy<SyntaxSet> = Lazy::new(SyntaxSet::load_defaults_newlines);
static THEME_SET: Lazy<ThemeSet> = Lazy::new(ThemeSet::load_defaults);

/// Highlight a string with syntect, returning HTML.
///
/// Test-only: the production diff path renders per-line HTML. The whole-hunk
/// fields on the wire are empty in current output (issue #2726).
#[cfg(test)] // allow-test-in-production: whole-string highlighting is the legacy test seam.
pub fn highlight_content(content: &str, path: &str) -> String {
    // allow-test-in-production: the highlight counter is the seam the counts-only read is measured with.
    super::work_metrics::side_highlight();
    let ext = ext_for_path(path);
    let syntax = SYNTAX_SET
        .find_syntax_by_extension(&ext)
        .unwrap_or_else(|| SYNTAX_SET.find_syntax_plain_text());

    let theme = &THEME_SET.themes["base16-ocean.dark"];

    highlighted_or_escape(
        content,
        highlighted_html_for_string(content, &SYNTAX_SET, syntax, theme),
    )
}

/// Resolve a whole-string highlight result, rendering the file text as text
/// when syntect failed.
///
/// The legacy whole-hunk fields are still on the `DiffHunk` wire type. If a
/// producer populates them, a view that injects them with
/// `dangerouslySetInnerHTML` under a `null` CSP (#830) must receive escaped
/// text. So this arm must escape: returning raw file contents would turn
/// markup in any opened file into live script. The success arm is safe alone
/// — syntect escapes its own output — which is why only the error arm needs
/// escaping. Same helper as the per-line fallback (#2152). Test-only: the
/// current hunk path leaves the whole-hunk fields empty (issue #2726).
#[cfg(test)] // allow-test-in-production: whole-string highlighting is the legacy test seam.
pub fn highlighted_or_escape(content: &str, highlighted: Result<String, syntect::Error>) -> String {
    highlighted.unwrap_or_else(|_| html_escape(content))
}

/// Minimal HTML escape for the highlighting fallback path, so a line we
/// couldn't tokenise still renders as text rather than injecting markup.
pub fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub const HIGHLIGHT_CANCEL_POLL_INTERVAL: usize = 128;

/// Highlight each line of a hunk independently, returning inline HTML aligned
/// 1:1 with `group`. Two stateful highlighters (one per side) are advanced in
/// lockstep so multi-line constructs — block comments, multi-line strings —
/// stay coloured correctly: a context line advances both sides, an add advances
/// only the new side, a remove only the old side.
pub fn highlight_group_lines_cancellable(
    group: &[DiffLine],
    path: &str,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<String>, super::DiffError> {
    use syntect::easy::HighlightLines;
    use syntect::html::{styled_line_to_highlighted_html, IncludeBackground};

    #[cfg(test)]
    // allow-test-in-production: the highlight counter is the seam the counts-only read is measured with.
    super::work_metrics::line_highlight();
    let ext = ext_for_path(path);
    let syntax = SYNTAX_SET
        .find_syntax_by_extension(&ext)
        .unwrap_or_else(|| SYNTAX_SET.find_syntax_plain_text());
    let theme = &THEME_SET.themes["base16-ocean.dark"];

    let mut old_h = HighlightLines::new(syntax, theme);
    let mut new_h = HighlightLines::new(syntax, theme);

    let render = |line: &DiffLine, ranges: Result<Vec<(syntect::highlighting::Style, &str)>, _>| {
        ranges
            .ok()
            .and_then(|r| styled_line_to_highlighted_html(&r, IncludeBackground::No).ok())
            .unwrap_or_else(|| html_escape(&line.content))
    };

    let mut highlighted = Vec::with_capacity(group.len());
    for (index, line) in group.iter().enumerate() {
        if index % HIGHLIGHT_CANCEL_POLL_INTERVAL == 0 && super::cancel::cancel_requested(cancel) {
            return Err(super::DiffError::Cancelled);
        }
        let with_nl = format!("{}\n", line.content);
        highlighted.push(match line.line_type.as_str() {
            "add" => render(line, new_h.highlight_line(&with_nl, &SYNTAX_SET)),
            "remove" => render(line, old_h.highlight_line(&with_nl, &SYNTAX_SET)),
            _ => {
                let _ = old_h.highlight_line(&with_nl, &SYNTAX_SET);
                render(line, new_h.highlight_line(&with_nl, &SYNTAX_SET))
            }
        });
    }
    Ok(highlighted)
}

/// Get file extension from path
pub fn ext_for_path(path: &str) -> String {
    std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_string()
}
