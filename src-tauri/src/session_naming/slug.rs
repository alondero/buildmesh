use std::collections::HashSet;

use super::words::{ADJECTIVES, NOUNS};
use rand::seq::IndexedRandom;

// Random name generation (word lists + combinatorics)

#[rustfmt::skip]
pub(super) static SLUG_REGEX: once_cell::sync::Lazy<regex::Regex> =
    once_cell::sync::Lazy::new(|| regex::Regex::new(r"^[a-z][a-z0-9-]{2,50}$").unwrap());

/// A node name is also its worktree directory and (in branched mode) its local
/// branch, so every name this module produces stays within this cap.
const MAX_NAME_CHARS: usize = 50;

// Public lifecycle API

fn is_windows_device_name(value: &str) -> bool {
    matches!(value, "con" | "prn" | "aux" | "nul")
        || value
            .strip_prefix("com")
            .is_some_and(|suffix| suffix.len() == 1 && suffix.as_bytes()[0].is_ascii_digit())
        || value
            .strip_prefix("lpt")
            .is_some_and(|suffix| suffix.len() == 1 && suffix.as_bytes()[0].is_ascii_digit())
}

pub fn is_valid_node_slug(value: &str) -> bool {
    SLUG_REGEX.is_match(value) && !is_windows_device_name(value)
}

pub fn worktree_name_for_display(display_name: &str) -> String {
    if display_name.trim().is_empty() || is_valid_node_slug(display_name) {
        display_name.to_string()
    } else {
        slugify_issue_title(display_name)
    }
}

/// Generate an initial random name for a newly spawned agent node.
/// Returns a three-word hyphenated slug (e.g. "bold-keen-brook").
pub fn on_spawn() -> String {
    let mut rng = rand::rng();
    let adj1 = ADJECTIVES.choose(&mut rng).unwrap();
    let adj2 = ADJECTIVES.choose(&mut rng).unwrap();
    let noun = NOUNS.choose(&mut rng).unwrap();
    format!("{}-{}-{}", adj1, adj2, noun)
}

/// Build the initial node name for a node spawned from a GitHub issue.
///
/// Composes `gh{issue_number}-{slug_from_title}` so the user can spot the
/// origin in the mesh list from the moment the spawn modal closes (e.g.
/// issue #123 "fix this feature" → `gh123-fix-this-feature`). The prefix is
/// the same on both spawn paths (`spawn_issue_agent` and the
/// `create_issue_node` two-stage flow that the desktop and mobile share).
///
/// Behaviour:
/// - Re-uses `slugify_issue_title` for the title → slug step, so all the
///   rules there (lowercase, hyphenation, 50-char cap, fallback to a
///   random default when the title is unslugifyable) carry over.
/// - Prepends `gh{n}-`. If the combined string is still under 50 chars the
///   result is final; otherwise it's truncated to 50 with a trailing-hyphen
///   re-trim (mirroring `slugify_issue_title`'s truncation step).
/// - Validates the final result against `SLUG_REGEX`. The only realistic
///   failure mode is a truncation that lands mid-token and yields something
///   that no longer matches (e.g. trailing punctuation in the digit run);
///   in that case we fall back to a plain random name so the caller always
///   gets a valid slug (an empty string would break worktree creation).
pub fn issue_node_name(issue_number: i64, title: &str) -> String {
    prefixed_node_name("gh", issue_number, title)
}

/// Build the initial node name for a node spawned from a GitHub pull request
/// (issue #420). `pr{N}-` prefix distinguishes PR-spawned nodes from
/// issue-spawned `gh{N}-` ones in the sidebar.
pub fn pr_node_name(pr_number: i64, title: &str) -> String {
    prefixed_node_name("pr", pr_number, title)
}

/// Build the initial node name for the **reviewer sibling** of a PR spawn.
///
/// The PR pill's "Spawn reviewer agent" path uses this instead of
/// [`pr_node_name`] so the reviewer does not derive the implementation node's
/// name. A worktree node's name is also its worktree directory (and branch)
/// name, so sharing one means sharing a worktree path — which
/// `git::worktree::provision_for_spawn` handles destructively on the warm-pool
/// branch and by silent directory-sharing on the cold branch. The `review`
/// token keeps the PR association readable, e.g. PR #123 "add pr chip" →
/// `pr123-review-add-pr-chip`.
///
/// Callers must still disambiguate against the mesh's existing names (see
/// [`disambiguate_node_name`]) — repeat reviewer spawns would otherwise collide
/// with the previous reviewer.
pub fn pr_reviewer_node_name(pr_number: i64, title: &str) -> String {
    prefixed_node_name("pr", pr_number, &format!("review {title}"))
}

/// Build the initial node name for the **reviewer** of a GitHub issue's
/// implementation node, e.g. issue #123 "fix it" → `gh123-review-fix-it`.
/// Same role and collision rules as [`pr_reviewer_node_name`].
pub fn issue_reviewer_node_name(issue_number: i64, title: &str) -> String {
    prefixed_node_name("gh", issue_number, &format!("review {title}"))
}

/// Build the initial node name for a reviewer of a borrowed source agent that
/// has no PR or issue of its own, e.g. `gh5-add-chip` → `review-gh5-add-chip`.
/// The result is capped at 50 chars by [`slugify_issue_title`].
pub fn agent_reviewer_node_name(source_name: &str) -> String {
    slugify_issue_title(&format!("review {source_name}"))
}

/// Cap on `base-2`, `base-3`, … attempts before falling back to a random
/// default. A mesh with this many same-named nodes is pathological; the
/// fallback guarantees a usable, in-cap name rather than looping.
const MAX_DISAMBIGUATION_ATTEMPTS: u32 = 50;

/// Return `base` when free, else `base-2`, `base-3`, … until an unused name is
/// found (or a random default after [`MAX_DISAMBIGUATION_ATTEMPTS`]).
///
/// `taken` is the set of names already in use — callers pass the target mesh's
/// `worktree_name`s, since that is what determines the on-disk worktree path.
/// (`db::list_agent_nodes_by_mesh` does not filter archived rows, so a closed
/// node keeps its name reserved; harmless, just surprising.)
///
/// `base` is assumed to be a valid slug — it is returned verbatim when free —
/// which `pr_reviewer_node_name` guarantees by construction. Generated
/// suffixes do satisfy `SLUG_REGEX` and the 50-char cap: the suffix is carved
/// out of `base` rather than appended past the limit.
pub fn disambiguate_node_name(base: &str, taken: &HashSet<String>) -> String {
    if !taken.contains(base) {
        return base.to_string();
    }
    for n in 2..=MAX_DISAMBIGUATION_ATTEMPTS {
        let candidate = suffixed(base, n);
        if !taken.contains(&candidate) {
            return candidate;
        }
    }
    on_spawn()
}

/// `base` + `-{n}`, keeping the total within the [`MAX_NAME_CHARS`] slug cap by
/// trimming the base (and any hyphen the cut exposes) before appending the suffix.
fn suffixed(base: &str, n: u32) -> String {
    let suffix = format!("-{n}");
    if base.len() + suffix.len() <= MAX_NAME_CHARS {
        return format!("{base}{suffix}");
    }
    let keep = MAX_NAME_CHARS - suffix.len();
    let trimmed = base.get(..keep).unwrap_or(base).trim_end_matches('-');
    format!("{trimmed}{suffix}")
}

/// Shared core for `issue_node_name` / `pr_node_name` — both flows just
/// pick a prefix and the rules below apply uniformly. Centralising the
/// [`MAX_NAME_CHARS`] cap, trailing-hyphen re-trim, and `SLUG_REGEX` /
/// `on_spawn()` fallback in one place means a future tweak (e.g. bumping the
/// cap) lands for every spawn source at once.
///
/// Wire format: `{prefix}{number}-{slug}` (no dash between prefix and
/// number — `gh123-fix-this-feature`, not `gh-123-fix-this-feature`).
/// This matches what existing users have on disk from previous builds
/// and what the existing issue-spawn tests pin.
pub(super) fn prefixed_node_name(prefix: &str, number: i64, title: &str) -> String {
    let slug = slugify_issue_title(title);
    let mut full = format!("{}{}-{}", prefix, number, slug);

    if full.len() > MAX_NAME_CHARS {
        full.truncate(MAX_NAME_CHARS);
        while full.ends_with('-') {
            full.pop();
        }
    }

    if SLUG_REGEX.is_match(&full) {
        full
    } else {
        on_spawn()
    }
}

/// Derive a node name from a GitHub issue title (issue #111).
///
/// Pipeline: lowercase → spaces/underscores become hyphens → strip
/// non-alphanumeric characters (keeping hyphens) → trim leading and trailing
/// hyphens → cap at [`MAX_NAME_CHARS`] (with another trailing-hyphen trim in
/// case truncation lands on one). If the result is empty, starts with a digit,
/// or otherwise fails `SLUG_REGEX`, fall back to a random default name from
/// `on_spawn()` so the caller always gets a valid name — an empty string
/// would break the worktree directory creation downstream.
///
/// Pure function — exposed for `spawn_issue_agent` / `create_issue_node` to
/// give issue-spawned nodes a meaningful initial identifier, and unit-tested
/// here so the rules stay pinned.
///
/// Note on rename interaction: the result is a non-default slug, so the LLM
/// rename path's `is_default_name` guard will see it as already-named and
/// skip the LLM rename for issue-spawned nodes. The user can still manually
/// rename via `rename_session`; making the LLM fire on issue-derived names
/// is tracked as a follow-up (would need a separate "rename_locked" column
/// to distinguish user/prior-LLM renames from issue-derived slugs).
pub fn slugify_issue_title(title: &str) -> String {
    // 1. lowercase, 2. spaces + underscores → hyphens
    let mut s: String = title.to_lowercase().replace([' ', '_'], "-");

    // 3. strip non-alphanumeric, keeping hyphens
    s.retain(|c| c.is_ascii_alphanumeric() || c == '-');

    // 4. trim leading and trailing hyphens
    s = s.trim_matches('-').to_string();

    // 5. cap at MAX_NAME_CHARS (re-trim trailing hyphens if truncation split a word)
    if s.len() > MAX_NAME_CHARS {
        s.truncate(MAX_NAME_CHARS);
        while s.ends_with('-') {
            s.pop();
        }
    }

    if is_windows_device_name(&s) {
        format!("{s}-node")
    } else if is_valid_node_slug(&s) {
        s
    } else {
        on_spawn()
    }
}

/// Check if a name matches the random default pattern (adj-adj-noun).
pub fn is_default_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split('-').collect();
    if parts.len() != 3 {
        return false;
    }
    ADJECTIVES.contains(&parts[0]) && ADJECTIVES.contains(&parts[1]) && NOUNS.contains(&parts[2])
}

pub(super) fn is_conversational_response(s: &str) -> bool {
    if s.contains('?') {
        return true;
    }
    let lower = s.to_lowercase();
    let conversational_prefixes = [
        "it looks like",
        "i'm not sure",
        "what can i",
        "how can i",
        "that looks like",
        "i don't",
        "this looks like",
        "it seems like",
        "i can help",
        "let me help",
    ];
    conversational_prefixes.iter().any(|p| lower.starts_with(p))
}

/// The slug shape the naming prompt asks for. A hyphen-joined answer with
/// *more* words is shortened to [`MAX_SLUG_TOKENS`] rather than refused: an
/// over-long slug is still a good name, and losing it over length costs the
/// node its rename for a cosmetic reason. Fewer than [`MIN_SLUG_TOKENS`] words
/// carries no information about the task, so that still spends an attempt to
/// retry the backend.
const MIN_SLUG_TOKENS: usize = 3;
const MAX_SLUG_TOKENS: usize = 5;

fn token_count(slug: &str) -> usize {
    slug.split('-').filter(|w| !w.is_empty()).count()
}

static AUTO_NAME_REGEX: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
    regex::Regex::new(r"^[a-z][a-z0-9]*(?:\.[a-z0-9]+)*(?:-[a-z0-9]+(?:\.[a-z0-9]+)*)*$").unwrap()
});

fn normalize_word(word: &str) -> String {
    let mut out = String::new();
    let mut chars = word.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if c == '.' {
            let prev_alnum = out
                .chars()
                .last()
                .is_some_and(|p| p.is_ascii_alphanumeric());
            let next_alnum = chars.peek().is_some_and(|n| n.is_ascii_alphanumeric());
            if prev_alnum && next_alnum {
                out.push('.');
            }
        }
    }
    out
}

/// Coerce a hyphen-joined model answer into a usable node name.
///
/// Length is clamped, not refused: empty tokens collapse, the tail is dropped
/// past [`MAX_SLUG_TOKENS`] words, and what remains is cut at
/// [`MAX_NAME_CHARS`] on a whole-word boundary.
///
/// `None` means the candidate cannot name the task: fewer than
/// [`MIN_SLUG_TOKENS`] words, characters `SLUG_REGEX` forbids, or words long
/// enough that the leading ones exceed the cap on their own. The regex
/// enforces slug syntax — a lowercase alphanumeric start, then lowercase
/// alphanumerics and hyphens inside the length bounds — not meaning: it rejects
/// punctuation, capitals and leading digits, and says nothing about whether the
/// words are a name or a sentence.
fn fit_slug(candidate: &str) -> Option<String> {
    let words: Vec<String> = candidate
        .split('-')
        .map(normalize_word)
        .filter(|word| !word.is_empty())
        .take(MAX_SLUG_TOKENS)
        .collect();
    if words.len() < MIN_SLUG_TOKENS {
        return None;
    }
    let mut slug = String::new();
    for word in &words {
        let with_separator = slug.len() + if slug.is_empty() { 0 } else { 1 } + word.len();
        if with_separator > MAX_NAME_CHARS {
            break;
        }
        if !slug.is_empty() {
            slug.push('-');
        }
        slug.push_str(word);
    }
    (token_count(&slug) >= MIN_SLUG_TOKENS && AUTO_NAME_REGEX.is_match(&slug)).then_some(slug)
}

/// [`fit_slug`] for a candidate built by joining the model's own whitespace
/// words, and deliberately without any of its truncation.
///
/// Such a response is ambiguous in a way a hyphen-joined one is not:
/// `fix auth token flow` is a name, `please rename it to fix auth flow` is a
/// sentence, and nothing in the words themselves separates them. Clamping the
/// second kind mints a plausible-looking name that describes nothing, so the
/// word count is checked without being enforced by truncation and the character
/// cap refuses rather than cuts. Both limits are load-bearing: a run past five
/// words loses its subject, and `configuration refactor documentation should
/// mention` fits in five words but joins to 51 characters, where cutting would
/// silently drop the sentence's last word.
///
/// A run of [`MIN_SLUG_TOKENS`] to [`MAX_SLUG_TOKENS`] words inside the
/// character cap is still normalised, which is what this path has always done
/// for word-separated answers.
fn fit_spaced_words(candidate: &str) -> Option<String> {
    if token_count(candidate) > MAX_SLUG_TOKENS
        || candidate.len() > MAX_NAME_CHARS
        || !candidate
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return None;
    }
    fit_slug(candidate)
}

/// Why a candidate was refused, for the error the user sees in the
/// "Couldn't auto-name" toast. The token count only ever reports a name that
/// was too thin; anything else failed the shape or the character cap.
fn slug_rejection(candidate: &str) -> String {
    let tokens = token_count(candidate);
    if tokens < MIN_SLUG_TOKENS {
        format!(
            "slug has {tokens} dash-separated tokens (expected {MIN_SLUG_TOKENS}-{MAX_SLUG_TOKENS}): '{candidate}'"
        )
    } else {
        format!(
            "slug is not {MIN_SLUG_TOKENS}-{MAX_SLUG_TOKENS} lowercase words joined by \
             hyphens within {MAX_NAME_CHARS} characters: '{candidate}'"
        )
    }
}

/// Turn one naming-backend response into a node slug, or an error the caller
/// charges against the node's rename budget.
///
/// Prefers the first hyphenated line, then fits it — clamped when it was
/// already hyphen-joined, shape-checked when its words had to be joined here.
/// A response that is not slug-shaped at all is the one case worth spending
/// another backend attempt on.
pub(super) fn slug_with_retry(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('`');
    if trimmed.split_whitespace().nth(5).is_some() && is_conversational_response(trimmed) {
        let preview = trimmed
            .char_indices()
            .nth(80)
            .map_or(trimmed, |(i, _)| &trimmed[..i]);
        return Err(format!(
            "naming LLM returned conversational response: '{}'",
            preview
        ));
    }

    // Extract just the first hyphenated slug-like line
    let candidate = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .find(|l| l.contains('-'))
        .map(|l| l.trim().trim_matches('"').trim_matches('`').to_lowercase())
        .unwrap_or_else(|| {
            raw.trim()
                .trim_matches('"')
                .trim_matches('`')
                .to_lowercase()
        });

    // No hyphen anywhere in the response: these are the model's own words, and
    // joining them here cannot tell a name from a sentence. The fallback below
    // has nothing to extract either — a joined candidate is a single
    // whitespace token — so this is the whole path.
    if !candidate.contains('-') {
        let joined = candidate.split_whitespace().collect::<Vec<_>>().join("-");
        return fit_spaced_words(&joined).ok_or_else(|| slug_rejection(&joined));
    }

    if let Some(slug) = fit_slug(&candidate) {
        return Ok(slug);
    }

    // Fallback: extract longest run of hyphenated words
    let fallback = candidate
        .split_whitespace()
        .filter(|w| w.contains('-'))
        .max_by_key(|w| w.split('-').count())
        .unwrap_or(&candidate)
        .to_string();

    fit_slug(&fallback).ok_or_else(|| slug_rejection(&candidate))
}

// Tests
