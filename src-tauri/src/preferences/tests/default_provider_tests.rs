//! Tests for the resolver::default_provider submodule — precedence resolver.

use super::super::resolver::{
    resolve_default_provider, resolve_reviewer_provider, resolve_reviewer_provider_or_default,
};

#[test]
fn resolve_precedence_explicit_wins() {
    assert_eq!(
        resolve_default_provider(Some("e".into()), Some("p".into()), Some("a".into())),
        "e"
    );
}

#[test]
fn resolve_precedence_falls_through_to_per_mesh() {
    assert_eq!(
        resolve_default_provider(None, Some("p".into()), Some("a".into())),
        "p"
    );
}

#[test]
fn resolve_precedence_falls_through_to_app_wide() {
    assert_eq!(resolve_default_provider(None, None, Some("a".into())), "a");
}

#[test]
fn resolve_precedence_falls_through_to_claude() {
    assert_eq!(resolve_default_provider(None, None, None), "claude");
}

#[test]
fn resolve_precedence_treats_empty_strings_as_absent() {
    assert_eq!(
        resolve_default_provider(Some("".into()), Some("".into()), Some("".into())),
        "claude"
    );
    assert_eq!(
        resolve_default_provider(Some("".into()), Some("p".into()), Some("a".into())),
        "p"
    );
}

#[test]
fn reviewer_resolution_prefers_explicit_then_mesh_then_app_wide() {
    assert_eq!(
        resolve_reviewer_provider(Some("e".into()), Some("m".into()), Some("a".into())),
        Some("e".into())
    );
    assert_eq!(
        resolve_reviewer_provider(None, Some("m".into()), Some("a".into())),
        Some("m".into())
    );
    assert_eq!(
        resolve_reviewer_provider(None, None, Some("a".into())),
        Some("a".into())
    );
    assert_eq!(resolve_reviewer_provider(None, None, None), None);
}

#[test]
fn reviewer_resolution_treats_blank_values_as_absent() {
    assert_eq!(
        resolve_reviewer_provider(Some("  ".into()), Some("\t".into()), Some(" a ".into())),
        Some("a".into())
    );
    assert_eq!(
        resolve_reviewer_provider(Some("  ".into()), Some("m".into()), Some("a".into())),
        Some("m".into())
    );
}

#[test]
fn reviewer_or_default_uses_reviewer_then_default_chain() {
    assert_eq!(
        resolve_reviewer_provider_or_default(
            None,
            Some("mesh-reviewer".into()),
            Some("app-reviewer".into()),
            Some("mesh-default".into()),
            Some("app-default".into()),
        ),
        "mesh-reviewer"
    );
    assert_eq!(
        resolve_reviewer_provider_or_default(
            None,
            None,
            Some("app-reviewer".into()),
            Some("mesh-default".into()),
            Some("app-default".into()),
        ),
        "app-reviewer"
    );
    assert_eq!(
        resolve_reviewer_provider_or_default(
            None,
            None,
            None,
            Some("mesh-default".into()),
            Some("app-default".into()),
        ),
        "mesh-default"
    );
    assert_eq!(
        resolve_reviewer_provider_or_default(None, None, None, None, None),
        "claude"
    );
    assert_eq!(
        resolve_reviewer_provider_or_default(
            Some("explicit".into()),
            Some("mesh-reviewer".into()),
            None,
            None,
            None,
        ),
        "explicit"
    );
}
