//! Default-provider precedence resolver.

/// Pure precedence resolver — kept separate from `load()` so it can be
/// unit-tested without touching disk. The order is:
///   1. `explicit` (e.g. caller-passed argument)
///   2. `per_mesh` (DB column on `meshes.default_provider`)
///   3. `app_wide` (buildmesh-wide preference)
///   4. `"claude"` hardcoded fallback (post-#538 unified harness id;
///
/// Empty strings are treated as absent at every layer so a blank entry in
/// the DB does not block lower layers from being consulted.
pub fn resolve_default_provider(
    explicit: Option<String>,
    per_mesh: Option<String>,
    app_wide: Option<String>,
) -> String {
    fn non_empty(s: Option<String>) -> Option<String> {
        s.filter(|v| !v.is_empty())
    }
    non_empty(explicit)
        .or_else(|| non_empty(per_mesh))
        .or_else(|| non_empty(app_wide))
        .unwrap_or_else(|| "claude".to_string())
}

pub fn resolve_reviewer_provider(
    explicit: Option<String>,
    per_mesh: Option<String>,
    app_wide: Option<String>,
) -> Option<String> {
    fn non_empty(s: Option<String>) -> Option<String> {
        s.map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    }
    non_empty(explicit)
        .or_else(|| non_empty(per_mesh))
        .or_else(|| non_empty(app_wide))
}

pub fn resolve_reviewer_provider_or_default(
    explicit_reviewer: Option<String>,
    per_mesh_reviewer: Option<String>,
    app_wide_reviewer: Option<String>,
    per_mesh_default: Option<String>,
    app_wide_default: Option<String>,
) -> String {
    resolve_reviewer_provider(explicit_reviewer, per_mesh_reviewer, app_wide_reviewer)
        .unwrap_or_else(|| resolve_default_provider(None, per_mesh_default, app_wide_default))
}
